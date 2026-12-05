import type { TelegramTextDeliveryPage } from "../../../extensions/telegram/prepared-text-api.js";

/** Only the Telegram planner creates these pages; never decoded from authored channelData. */
export type CommandReplyPages = {
  remaining: readonly TelegramTextDeliveryPage[];
  accepted: number;
  skipped?: number;
  transcriptMessageId?: string;
  lastMessageId?: string;
};
