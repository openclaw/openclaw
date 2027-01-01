import type { BotFullInfo } from "grammy/types";

export type TelegramBotInfo = BotFullInfo;

export function resolveTelegramBotHasTopicsEnabled(me: unknown): boolean {
  return (
    me !== null &&
    typeof me === "object" &&
    "has_topics_enabled" in me &&
    me.has_topics_enabled === true
  );
}

export function normalizeTelegramBotInfo(value: unknown): TelegramBotInfo | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const bot = value as Record<string, unknown>;
  if (
    typeof bot.id !== "number" ||
    bot.is_bot !== true ||
    typeof bot.first_name !== "string" ||
    (bot.username !== undefined && typeof bot.username !== "string")
  ) {
    return undefined;
  }
  return {
    id: bot.id,
    is_bot: true,
    first_name: bot.first_name,
    ...(typeof bot.username === "string" ? { username: bot.username } : {}),
    ...(Array.isArray(bot.active_usernames) &&
    bot.active_usernames.every((name) => typeof name === "string")
      ? { active_usernames: bot.active_usernames }
      : {}),
    ...(typeof bot.last_name === "string" ? { last_name: bot.last_name } : {}),
    ...(typeof bot.language_code === "string" ? { language_code: bot.language_code } : {}),
    can_join_groups: bot.can_join_groups === true,
    can_read_all_group_messages: bot.can_read_all_group_messages === true,
    can_manage_bots: bot.can_manage_bots === true,
    supports_guest_queries: bot.supports_guest_queries === true,
    supports_inline_queries: bot.supports_inline_queries === true,
    ...(typeof bot.inline_query_placeholder === "string"
      ? { inline_query_placeholder: bot.inline_query_placeholder }
      : {}),
    needs_inline_query_location: bot.needs_inline_query_location === true,
    supports_join_request_queries: bot.supports_join_request_queries === true,
    can_connect_to_business: bot.can_connect_to_business === true,
    has_main_web_app: bot.has_main_web_app === true,
    has_topics_enabled: resolveTelegramBotHasTopicsEnabled(bot),
    has_topic_sidebar: bot.has_topic_sidebar === true,
    allows_users_to_create_topics: bot.allows_users_to_create_topics === true,
  };
}
