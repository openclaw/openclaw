import type { ChannelCommandSource } from "openclaw/plugin-sdk/channel-inbound";
import {
  isAbortRequestText,
  isBtwRequestText,
} from "openclaw/plugin-sdk/command-primitives-runtime";
import type { FeishuMessageEvent } from "./event-types.js";
import {
  normalizeFeishuCommandProbeBody,
  parseFeishuMessageEvent,
  projectFeishuCommandSource,
} from "./message-content.js";

export function getFeishuSequentialKey(params: {
  accountId: string;
  event: FeishuMessageEvent;
  preparedContent?: string;
  preparedCommandSource?: ChannelCommandSource;
  botOpenId?: string;
  isControlCommandMessage: (text: string) => boolean;
}): string {
  const { accountId, event, botOpenId, preparedContent, isControlCommandMessage } = params;
  const chatId = event.message.chat_id?.trim() || "unknown";
  const baseKey = `feishu:${accountId}:${chatId}`;
  const source =
    params.preparedCommandSource ??
    (preparedContent === undefined
      ? parseFeishuMessageEvent(event, botOpenId).commandSource
      : undefined);
  const text = source
    ? projectFeishuCommandSource(source)
    : normalizeFeishuCommandProbeBody(preparedContent ?? "");

  if (isAbortRequestText(text)) {
    return `${baseKey}:control`;
  }

  if (isBtwRequestText(text)) {
    return `${baseKey}:btw`;
  }

  // Commands that may run inference must not hold the abort lane.
  return isControlCommandMessage(text) ? `${baseKey}:commands` : baseKey;
}
