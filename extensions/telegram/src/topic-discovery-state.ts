import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { getTelegramRuntime } from "./runtime.js";
import { resolveTelegramBotUserIdFromToken } from "./token-fingerprint.js";
import { resolveTelegramToken } from "./token.js";

export function openTelegramTopicProgress(assertCurrent?: () => void) {
  return getTelegramRuntime().state.openKeyedStoreV2<true | { displayUntil: number }>(
    {
      namespace: "telegram.topic-discovery",
      retention: "retained",
    },
    assertCurrent && { assertCurrent },
  );
}

function deletionPrefix(accountId: string, chatId: string, botUserId?: number) {
  const identity = chatId.startsWith("-") ? [accountId, chatId] : [accountId, chatId, botUserId];
  return `deleted.${sha256Hex(JSON.stringify(identity))}.`;
}

export function telegramTopicDeletionKey(
  accountId: string,
  chatId: string,
  threadId: number,
  botUserId?: number,
) {
  if (!chatId.startsWith("-") && !botUserId) {
    throw new Error("Check the configured bot account before deleting a private topic.");
  }
  return deletionPrefix(accountId, chatId, botUserId) + String(threadId);
}

export async function readDeletedTelegramTopics(
  accountId: string,
  chatId: string,
  cfg: OpenClawConfig,
) {
  const ids = new Set<number>();
  const direct = !chatId.startsWith("-");
  const botUserId = direct
    ? resolveTelegramBotUserIdFromToken(resolveTelegramToken(cfg, { accountId }).token)
    : undefined;
  if (direct && !botUserId) {
    return ids;
  }
  const store = openTelegramTopicProgress();
  const prefix = deletionPrefix(accountId, chatId, botUserId);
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
      cursor = key;
    }
    if (page.length < limit) {
      return ids;
    }
  }
}
