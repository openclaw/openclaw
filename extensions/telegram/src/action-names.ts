import type { ChannelMessageActionName } from "openclaw/plugin-sdk/channel-contract";

export const TELEGRAM_THREAD_CONTROLS = [
  "thread-close",
  "thread-reopen",
  "thread-hide",
  "thread-unhide",
] as const satisfies readonly ChannelMessageActionName[];
export type TelegramThreadControl = (typeof TELEGRAM_THREAD_CONTROLS)[number];

export function isTelegramThreadControl(action: string): action is TelegramThreadControl {
  return TELEGRAM_THREAD_CONTROLS.some((control) => control === action);
}

export const TELEGRAM_MESSAGE_ACTION_MAP = {
  delete: "deleteMessage",
  edit: "editMessage",
  "emoji-list": "emoji-list",
  poll: "poll",
  react: "react",
  read: "read",
  "thread-list": "thread-list",
  send: "sendMessage",
  sticker: "sendSticker",
  "sticker-search": "searchSticker",
  "topic-create": "createForumTopic",
  "topic-edit": "editForumTopic",
  "thread-close": "thread-close",
  "thread-reopen": "thread-reopen",
  "thread-hide": "thread-hide",
  "thread-unhide": "thread-unhide",
  "thread-delete": "thread-delete",
} as const satisfies Partial<Record<ChannelMessageActionName, string>>;
