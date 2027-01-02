import { createDedupeCache } from "openclaw/plugin-sdk/dedupe-runtime";

const PER_CHAT_WARNING_CACHE_MAX_SIZE = 512;
const startupWarned = new Set<string>();
const perChatWarned = createDedupeCache({
  maxSize: PER_CHAT_WARNING_CACHE_MAX_SIZE,
  ttlMs: 0,
});

export function warnGroupAllowlistMisconfigOnce(params: {
  groupPolicy: string;
  hasGroupAllowFrom: boolean;
  accountId: string;
  log: (message: string) => void;
}): boolean {
  if (params.groupPolicy !== "allowlist") {
    return false;
  }
  if (params.hasGroupAllowFrom) {
    return false;
  }
  const key = `imessage:${params.accountId}`;
  if (startupWarned.has(key)) {
    return false;
  }
  startupWarned.add(key);
  params.log(
    `imessage: groupPolicy="allowlist" for account "${params.accountId}" but no group sender allowlist is configured ` +
      `(channels.imessage.groupAllowFrom, or its allowFrom fallback). ` +
      `Every inbound group message will be dropped. ` +
      `Set channels.imessage.groupAllowFrom (sender handles, chat targets like chat_id:<id>, or "*") to admit group senders, ` +
      `and optionally add channels.imessage.groups entries to scope which chats are allowed.`,
  );
  return true;
}

export function warnGroupAllowlistDropPerChatOnce(params: {
  accountId: string;
  chatId: string | number | undefined;
  log: (message: string) => void;
}): boolean {
  const chat = params.chatId == null ? "" : String(params.chatId).trim();
  if (!chat) {
    return false;
  }
  const key = `imessage:${params.accountId}:${chat}`;
  if (perChatWarned.check(key)) {
    return false;
  }
  params.log(
    `imessage: dropping group message from chat_id=${chat} (account "${params.accountId}") — ` +
      `not in channels.imessage.groups allowlist. ` +
      `Add channels.imessage.groups["${chat}"] or channels.imessage.groups["*"] to allow it.`,
  );
  return true;
}
