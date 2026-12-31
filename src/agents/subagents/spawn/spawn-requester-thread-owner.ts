import {
  normalizeOptionalString,
  normalizeOptionalThreadValue,
} from "@openclaw/normalization-core/string-coerce";
import { getLoadedChannelPluginForRead } from "../../../channels/plugins/registry-loaded.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { normalizeMessageChannel } from "../../../utils/message-channel-core.js";

export async function requesterAccountOwnsTelegramPrivateTopic(params: {
  cfg: OpenClawConfig;
  requesterAgentId: string;
  channel?: string;
  accountId?: string;
  to?: string;
  threadId?: string | number;
}): Promise<boolean> {
  const to = normalizeOptionalString(params.to);
  const accountId = normalizeOptionalString(params.accountId);
  if (normalizeMessageChannel(params.channel) !== "telegram" || !to || !accountId) {
    return false;
  }
  const messaging = getLoadedChannelPluginForRead("telegram")?.messaging;
  if (messaging?.inferTargetChatType?.({ to }) !== "direct") {
    return false;
  }
  try {
    const route = await messaging.resolveOutboundSessionRoute?.({
      cfg: params.cfg,
      agentId: params.requesterAgentId,
      accountId,
      target: to,
      threadId: params.threadId,
    });
    return normalizeOptionalThreadValue(route?.threadId) !== undefined;
  } catch {
    return false;
  }
}
