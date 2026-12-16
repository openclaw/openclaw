import { parseDateStringTimestampMs } from "openclaw/plugin-sdk/number-runtime";
import {
  createDiscordHistorySenderProvenance,
  resolveDiscordHistoryMediaIds,
  type DiscordHistoryEntry,
} from "./message-handler.history.js";
import type { DiscordMessagePreflightContext } from "./message-handler.preflight.types.js";
import { formatDiscordMessageHistoryText } from "./message-text.js";
import type { DiscordSenderIdentity } from "./sender-identity.js";

export function buildDiscordPreflightHistoryEntry(params: {
  isGuildMessage: boolean;
  historyLimit: number;
  message: DiscordMessagePreflightContext["message"];
  messageText: string;
  senderLabel: string;
  sender: Pick<DiscordSenderIdentity, "id" | "name" | "tag">;
  memberRoleIds: readonly string[];
}): DiscordHistoryEntry | undefined {
  const textForHistory = formatDiscordMessageHistoryText(params.message, params.messageText);
  return params.isGuildMessage && params.historyLimit > 0 && textForHistory
    ? {
        sender: params.senderLabel,
        body: textForHistory,
        timestamp: parseDateStringTimestampMs(params.message.timestamp),
        messageId: params.message.id,
        mediaIds: resolveDiscordHistoryMediaIds(params.message),
        senderProvenance: createDiscordHistorySenderProvenance(params),
      }
    : undefined;
}
