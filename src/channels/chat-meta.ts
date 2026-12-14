import { expectDefined } from "@openclaw/normalization-core";
import { resolveBundledPluginsDir } from "../plugins/bundled-dir.js";
import { buildChatChannelMetaById, type ChatChannelMeta } from "./chat-meta-shared.js";
import { CHAT_CHANNEL_ORDER, type ChatChannelId } from "./ids.js";

let chatChannelMetaCache:
  | { cacheKey: string; metaById: Record<ChatChannelId, ChatChannelMeta> }
  | undefined;

function getChatChannelMetaById(): Record<ChatChannelId, ChatChannelMeta> {
  const cacheKey = resolveBundledPluginsDir(process.env) ?? "";
  if (chatChannelMetaCache?.cacheKey !== cacheKey) {
    chatChannelMetaCache = { cacheKey, metaById: buildChatChannelMetaById() };
  }
  return chatChannelMetaCache.metaById;
}

export function listChatChannels(): ChatChannelMeta[] {
  const metaById = getChatChannelMetaById();
  return CHAT_CHANNEL_ORDER.map((id) => metaById[id]).filter((meta): meta is ChatChannelMeta =>
    Boolean(meta),
  );
}

export function findChatChannelMeta(id: ChatChannelId): ChatChannelMeta | undefined {
  return getChatChannelMetaById()[id];
}

export function getChatChannelMeta(id: ChatChannelId): ChatChannelMeta {
  return expectDefined(findChatChannelMeta(id), `chat channel meta for ${id}`);
}
