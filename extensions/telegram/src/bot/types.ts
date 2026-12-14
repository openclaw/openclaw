import type { Context } from "grammy";
import type { ChatFullInfo, Message, Update, UserFromGetMe } from "grammy/types";

export type { StreamingMode as TelegramStreamMode } from "openclaw/plugin-sdk/channel-outbound";

export type TelegramChatDetails = {
  id?: number | string;
  available_reactions?: ChatFullInfo["available_reactions"] | null;
  is_forum?: boolean;
};
export type TelegramGetChat = (chatId: number | string) => Promise<TelegramChatDetails>;

export type TelegramContext = {
  message: Message;
  update?: Update;
  me?: UserFromGetMe;
  getFile: Context["getFile"];
};

export interface StickerMetadata {
  emoji?: string;
  setName?: string;
  fileId?: string;
  fileUniqueId?: string;
  cachedDescription?: string;
}
