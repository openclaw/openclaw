import { sha256HexPrefixCore } from "@openclaw/normalization-core/node-crypto";

export function normalizeConversationPeerId(channel: string, value: string): string {
  let normalized = value.trim();
  const channelPrefix = `${channel.trim().toLowerCase()}:`;
  if (normalized.toLowerCase().startsWith(channelPrefix)) {
    normalized = normalized.slice(channelPrefix.length).trim();
  }
  return normalized.replace(/^(user|channel|group|conversation|room|dm|thread):/i, "").trim();
}

export function buildConversationRef(params: {
  channel: string;
  accountId: string;
  kind: "channel" | "direct" | "group";
  peerId: string;
  parentConversationRef?: string;
  threadId?: string;
}): string {
  const hash = sha256HexPrefixCore(
    JSON.stringify([
      params.channel,
      params.accountId,
      params.kind,
      params.peerId,
      params.parentConversationRef ?? "",
      params.threadId ?? "",
    ]),
    32,
  );
  return `conv_${hash}`;
}
