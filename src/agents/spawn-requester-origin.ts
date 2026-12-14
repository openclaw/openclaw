import {
  normalizeOptionalString,
  normalizeOptionalThreadValue,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeChatType, type ChatType } from "../channels/chat-type.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { ReplyToMode } from "../config/types.base.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { McpCurrentConversationOrigin } from "../gateway/mcp-grant-store.js";
import {
  loadFacadeModuleAtLocationSync,
  resolveBundledPublicSurfaceLocation,
} from "../plugin-sdk/facade-loader.js";
import { resolveFirstBoundAccountId } from "../routing/bound-account-read.js";
import { normalizeDeliveryContext } from "../utils/delivery-context.shared.js";

const KIND_PREFIX_TO_CHAT_TYPE: ReadonlyMap<string, ChatType> = new Map([
  ["room:", "channel"],
  ["channel:", "channel"],
  ["conversation:", "channel"],
  ["chat:", "channel"],
  ["thread:", "channel"],
  ["topic:", "channel"],
  ["group:", "group"],
  ["team:", "group"],
  ["user:", "direct"],
  ["dm:", "direct"],
  ["pm:", "direct"],
]);

const GENERIC_PREFIX_PATTERN = /^[a-z][a-z0-9_-]*:/i;

function inferPeerKindFromBareId(value: string): ChatType | undefined {
  if (value.startsWith("@")) {
    return "direct";
  }
  if (value.startsWith("!") || value.startsWith("#")) {
    return "channel";
  }
  return undefined;
}

function extractRequesterPeer(
  channelId: string | undefined,
  requesterTo: string | undefined,
): { peerId?: string; peerKind?: ChatType } {
  if (!requesterTo) {
    return {};
  }
  const raw = requesterTo.trim();
  if (!raw) {
    return {};
  }
  const normalizedChannel = channelId?.trim().toLowerCase();
  const channelPrefix = normalizedChannel ? `${normalizedChannel}:` : undefined;
  let inferredKind: ChatType | undefined;
  let allowBareIdKindOverride = false;
  let value = raw;
  while (true) {
    const match = GENERIC_PREFIX_PATTERN.exec(value);
    if (!match) {
      break;
    }
    const prefix = match[0].toLowerCase();
    const kindFromPrefix = KIND_PREFIX_TO_CHAT_TYPE.get(prefix);
    if (!kindFromPrefix && prefix !== channelPrefix) {
      break;
    }
    inferredKind ??= kindFromPrefix;
    allowBareIdKindOverride ||= prefix === channelPrefix || prefix === "room:";
    value = value.slice(prefix.length).trim();
  }
  const bareIdKind = value ? inferPeerKindFromBareId(value) : undefined;
  if (bareIdKind && (!inferredKind || allowBareIdKindOverride)) {
    inferredKind = bareIdKind;
  }
  return { peerId: value || undefined, peerKind: inferredKind };
}

function isTelegramPrivateTopic(params: {
  requesterTo?: string;
  requesterThreadId?: string | number;
  requesterChatType?: ChatType;
  requesterSessionEntry?: Pick<SessionEntry, "chatType" | "delivery">;
}): boolean {
  const location = resolveBundledPublicSurfaceLocation({
    dirName: "telegram",
    artifactBasename: "session-key-api.js",
  });
  if (!location) {
    return false;
  }
  const entry = params.requesterSessionEntry;
  const delivery = entry?.delivery;
  const route = {
    to: params.requesterTo,
    threadId: params.requesterThreadId,
    chatType: normalizeChatType(params.requesterChatType),
    ...(delivery?.kind === "external" &&
    (delivery.context.channel ?? delivery.origin.provider)?.trim().toLowerCase() === "telegram"
      ? {
          sessionTo: delivery.context.to ?? delivery.origin.to,
          sessionChatType: normalizeChatType(entry?.chatType ?? delivery.origin.chatType),
        }
      : {}),
  };
  let api: { isTelegramPrivateTopicRoute?: (params: typeof route) => boolean } | undefined;
  try {
    api = loadFacadeModuleAtLocationSync<{
      isTelegramPrivateTopicRoute?: (params: typeof route) => boolean;
    }>({ location });
  } catch {
    return false;
  }
  return typeof api?.isTelegramPrivateTopicRoute === "function"
    ? api.isTelegramPrivateTopicRoute(route)
    : false;
}

export function resolveRequesterOriginForChild(params: {
  cfg: OpenClawConfig;
  targetAgentId: string;
  requesterAgentId: string;
  requesterChannel?: string;
  requesterAccountId?: string;
  requesterTo?: string;
  requesterThreadId?: string | number;
  requesterChatType?: ChatType;
  requesterSessionEntry?: Pick<SessionEntry, "chatType" | "delivery">;
  requesterGroupSpace?: string | null;
  requesterMemberRoleIds?: string[];
}) {
  const { peerId: normalizedPeerId, peerKind: inferredPeerKind } = extractRequesterPeer(
    params.requesterChannel,
    params.requesterTo,
  );
  const isCrossAgent = params.targetAgentId !== params.requesterAgentId;
  const preserveRequesterAccount =
    isCrossAgent &&
    params.requesterChannel?.trim().toLowerCase() === "telegram" &&
    Boolean(normalizeOptionalString(params.requesterAccountId)) &&
    isTelegramPrivateTopic(params);
  const rawPeerIdAlias = params.requesterTo?.trim();
  const boundAccountId =
    params.requesterChannel && isCrossAgent && !preserveRequesterAccount
      ? resolveFirstBoundAccountId({
          cfg: params.cfg,
          channelId: params.requesterChannel,
          agentId: params.targetAgentId,
          peerId: normalizedPeerId,
          exactPeerIdAliases:
            rawPeerIdAlias && rawPeerIdAlias !== normalizedPeerId ? [rawPeerIdAlias] : undefined,
          peerKind: inferredPeerKind,
          groupSpace: params.requesterGroupSpace,
          memberRoleIds: params.requesterMemberRoleIds,
        })
      : undefined;
  return normalizeDeliveryContext({
    channel: params.requesterChannel,
    accountId: boundAccountId ?? params.requesterAccountId,
    to: params.requesterTo,
    threadId: params.requesterThreadId,
  });
}

export type SpawnRequesterConversationSource = {
  agentTo?: string;
  agentThreadId?: string | number;
  currentMessagingTarget?: string;
  currentChannelId?: string;
  currentThreadTs?: string | number;
  currentChatType?: ChatType;
  currentConversationOrigin?: McpCurrentConversationOrigin;
};

export function resolveSpawnRequesterConversationTarget(source: SpawnRequesterConversationSource): {
  to?: string;
  threadId?: string | number;
} {
  const to = normalizeOptionalString(source.agentTo);
  const threadId = normalizeOptionalThreadValue(source.agentThreadId);
  if (to || threadId !== undefined) {
    return { to, threadId };
  }
  if (source.currentConversationOrigin === "caller-token") {
    return {};
  }
  return {
    to:
      normalizeOptionalString(source.currentMessagingTarget) ??
      normalizeOptionalString(source.currentChannelId),
    threadId: normalizeOptionalThreadValue(source.currentThreadTs),
  };
}

export function resolveRequesterDeliveryThreadId(source: {
  agentChannel?: string;
  agentThreadId?: string | number;
  currentThreadTs?: string;
  currentMessageId?: string | number;
  replyToMode?: ReplyToMode;
}): string | number | undefined {
  if (
    source.agentChannel === "slack" &&
    source.replyToMode === "off" &&
    source.currentThreadTs !== undefined &&
    source.currentThreadTs === source.currentMessageId
  ) {
    return undefined;
  }
  return source.currentThreadTs ?? source.agentThreadId;
}
