import type { ChannelMessageActionAdapter } from "openclaw/plugin-sdk/channel-contract";

const FEISHU_NATIVE_CHAT_TARGET_ALIASES = ["chatId", "chat_id", "channel_id"];

const messageMutationTargetAliases = {
  aliases: ["messageId", ...FEISHU_NATIVE_CHAT_TARGET_ALIASES],
  deliveryTargetAliases: FEISHU_NATIVE_CHAT_TARGET_ALIASES,
};

export const messageActionTargetAliases = {
  read: { aliases: ["messageId"] },
  edit: messageMutationTargetAliases,
  pin: messageMutationTargetAliases,
  unpin: messageMutationTargetAliases,
  "list-pins": { aliases: ["chatId"] },
  "channel-info": { aliases: ["chatId"] },
} satisfies NonNullable<ChannelMessageActionAdapter["messageActionTargetAliases"]>;
