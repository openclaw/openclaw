import { sha256HexPrefixCore } from "@openclaw/normalization-core/node-crypto";
import { formatConversationRef } from "../shared/conversation-ref.js";

export function normalizeConversationPeerId(channel: string, value: string): string {
  let normalized = value.trim();
  const channelPrefix = `${channel.trim().toLowerCase()}:`;
  if (normalized.toLowerCase().startsWith(channelPrefix)) {
    normalized = normalized.slice(channelPrefix.length).trim();
  }
  return normalized.replace(/^(user|channel|group|conversation|room|dm|thread):/i, "").trim();
}

export function buildConversationRef(params: Parameters<typeof formatConversationRef>[0]): string {
  return formatConversationRef(params, sha256HexPrefixCore);
}
