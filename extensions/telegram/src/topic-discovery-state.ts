import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { getTelegramRuntime } from "./runtime.js";

export function openTelegramTopicProgress() {
  return getTelegramRuntime().state.openKeyedStoreV2<true>({
    namespace: "telegram.topic-discovery",
    retention: "retained",
  });
}

function deletionPrefix(accountId: string, chatId: string) {
  return `deleted.${sha256Hex(JSON.stringify([accountId, chatId]))}.`;
}

export function telegramTopicDeletionKey(accountId: string, chatId: string, threadId: number) {
  return deletionPrefix(accountId, chatId) + String(threadId);
}

export async function readDeletedTelegramTopics(accountId: string, chatId: string) {
  const store = openTelegramTopicProgress();
  const prefix = deletionPrefix(accountId, chatId);
  const ids = new Set<number>();
  let cursor = prefix;
  const limit = 256;
  for (;;) {
    const page = await store.entriesInKeyRange({
      keyStartInclusive: cursor,
      keyEndExclusive: prefix + "~",
      exclusiveStart: true,
      limit,
    });
    for (const { key } of page) {
      ids.add(Number(key.slice(prefix.length)));
    }
    if (page.length < limit) {
      return ids;
    }
    cursor = page[page.length - 1].key;
  }
}
