import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeChatType, type ChatType } from "../../channels/chat-type.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { ChannelId } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveFirstBoundAccountId } from "../../routing/bound-account-read.js";
import { normalizeTargetForProvider } from "./target-normalization.js";

export function addTargetCandidates(candidates: Set<string>, value: string, channel?: ChannelId) {
  const normalized = normalizeOptionalString(value);
  if (!normalized) {
    return;
  }
  candidates.add(normalized);
  const unprefixed = normalized.replace(/^(channel|group|user):/i, "").trim();
  if (unprefixed && unprefixed !== normalized) {
    candidates.add(unprefixed);
  }
  if (channel !== undefined) {
    const target = normalizeTargetForAccountBinding(channel, value);
    if (target) {
      addTargetCandidates(candidates, target);
    }
  }
}

function normalizeTargetForAccountBinding(channel: ChannelId, target: string): string | undefined {
  try {
    return normalizeTargetForProvider(channel, target);
  } catch {
    return undefined;
  }
}

function inferPeerKindForAccountBinding(
  channel: ChannelId,
  target: string,
  channelPlugin?: ChannelPlugin,
): ChatType | undefined {
  const inferred = normalizeChatType(
    channelPlugin?.messaging?.inferTargetChatType?.({ to: target }),
  );
  if (inferred) {
    return inferred;
  }
  const normalized = normalizeTargetForAccountBinding(channel, target);
  const candidates = [target, normalized].filter((value): value is string => Boolean(value));
  if (candidates.some((value) => /^user:/i.test(value))) {
    return "direct";
  }
  if (candidates.some((value) => /^(channel|group):/i.test(value))) {
    return "channel";
  }
  return undefined;
}

export function resolveMessageAgentBinding(
  cfg: OpenClawConfig,
  agentId: string,
  channel: ChannelId,
  plugin: ChannelPlugin,
  { target, parentTarget }: { target?: string; parentTarget?: string },
): string | undefined {
  const candidates = new Set<string>();
  if (target) {
    addTargetCandidates(candidates, target, channel);
  }
  const resolveRef =
    plugin.threading?.resolveCurrentChannelId &&
    plugin.conversationBindings?.resolveConversationRef;
  const conversation = target ? resolveRef?.({ conversationId: target }) : undefined;
  if (conversation?.conversationId) {
    addTargetCandidates(candidates, conversation.conversationId);
  }
  const [peerId, ...exactPeerIdAliases] = candidates;
  const parent = conversation?.parentConversationId ?? parentTarget;
  let parentPeerIds: Set<string> | undefined;
  if (parent && parent !== target) {
    parentPeerIds = new Set();
    addTargetCandidates(parentPeerIds, parent, channel);
  }
  return resolveFirstBoundAccountId({
    cfg,
    agentId,
    channelId: channel,
    peerId,
    exactPeerIdAliases,
    canonicalPeerId:
      conversation && resolveRef
        ? (conversationId, accountId) => resolveRef({ conversationId, accountId })?.conversationId
        : undefined,
    parentPeerIds,
    peerKind: target ? inferPeerKindForAccountBinding(channel, target, plugin) : undefined,
  });
}
