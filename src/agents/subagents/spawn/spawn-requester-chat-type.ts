import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ChatType } from "../../../channels/chat-type.js";
import { getLoadedChannelPluginForRead } from "../../../channels/plugins/registry-loaded.js";
import { normalizeMessageChannel } from "../../../utils/message-channel-core.js";

/** Chat type of a spawn requester's conversation, as its loaded channel plugin reads the target. */
export function inferSpawnRequesterChatType(params: {
  channel?: string;
  to?: string;
}): ChatType | undefined {
  const channel = normalizeMessageChannel(params.channel);
  const to = normalizeOptionalString(params.to);
  if (!channel || !to) {
    return undefined;
  }
  return getLoadedChannelPluginForRead(channel)?.messaging?.inferTargetChatType?.({
    to,
  });
}
