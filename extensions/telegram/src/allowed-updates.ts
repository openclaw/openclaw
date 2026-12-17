import { API_CONSTANTS } from "grammy";

type TelegramUpdateType = (typeof API_CONSTANTS.ALL_UPDATE_TYPES)[number];

const DEFAULT_TELEGRAM_UPDATE_TYPES: ReadonlyArray<TelegramUpdateType> =
  API_CONSTANTS.DEFAULT_UPDATE_TYPES;

const TELEGRAM_WIDGET_QUERY_UPDATE = bindUpdateName("widget_query");

function bindUpdateName(name: string): TelegramUpdateType {
  // SAFETY: Bot API 10.4 lists widget_query as an update type; only grammY's typings predate it.
  return name as TelegramUpdateType;
}

export function resolveTelegramAllowedUpdates(): ReadonlyArray<TelegramUpdateType> {
  const updates: TelegramUpdateType[] = DEFAULT_TELEGRAM_UPDATE_TYPES.filter(
    (type) => type !== "stopped_message_generation",
  );
  for (const type of ["message_reaction", "channel_post", TELEGRAM_WIDGET_QUERY_UPDATE] as const) {
    if (!updates.includes(type)) {
      updates.push(type);
    }
  }
  return updates;
}
