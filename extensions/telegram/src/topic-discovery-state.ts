import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { normalizeTelegramApiRoot } from "./api-root.js";
import { getTelegramRuntime } from "./runtime.js";
import { resolveTelegramAccountBotId } from "./token.js";

export type TelegramTopicCacheObservation = {
  cacheId: string;
  privateTopic?: { stored: string | null; memory: string | null };
};

export type TelegramTopicCleanup = {
  accountId: string;
  cache: TelegramTopicCacheObservation[];
  bindings?: string[];
};

type TopicProgress =
  | true
  | { displayUntil: number }
  | { cleanup: TelegramTopicCleanup }
  | { retainedBinding: true };

export function openTelegramTopicProgress(assertCurrent?: () => void) {
  return getTelegramRuntime().state.openKeyedStoreV2<TopicProgress>(
    {
      namespace: "telegram.topic-discovery",
      retention: "retained",
    },
    assertCurrent && { assertCurrent },
  );
}

function deletionPrefix(accountId: string, chatId: string, botUserId?: number, apiRoot?: string) {
  // A forum topic is shared by every bot on the same Telegram endpoint.
  // A separate root can point at a test network with overlapping chat IDs.
  const direct = !chatId.startsWith("-");
  // Serialize the same URL prefix used for requests. Keep proxy paths, but
  // collapse equivalent host casing, dot segments and default ports.
  const root = new URL(`${normalizeTelegramApiRoot(apiRoot)}/`).href;
  const chat = `deleted.${sha256Hex(JSON.stringify([root, direct ? accountId : null, chatId]))}.`;
  // A private cache retirement scan includes all prior bots on this account.
  return direct && botUserId ? `${chat}${botUserId}.` : chat;
}

export function telegramTopicDeletionKey(
  accountId: string,
  chatId: string,
  threadId: number,
  botUserId?: number,
  apiRoot?: string,
) {
  if (!chatId.startsWith("-") && !botUserId) {
    throw new Error("Check the configured bot account before deleting a private topic.");
  }
  return deletionPrefix(accountId, chatId, botUserId, apiRoot) + String(threadId);
}

export async function readTelegramTopicDeletions(
  keys: readonly string[],
  assertCurrent?: () => void,
  unverified?: Set<string>,
) {
  const deleted = new Set<string>();
  if (keys.length === 0) {
    return deleted;
  }
  const store = openTelegramTopicProgress(assertCurrent);
  const maxLookupKeys = 10_000;
  for (let offset = 0; offset < keys.length; offset += maxLookupKeys) {
    const batch = keys.slice(offset, offset + maxLookupKeys);
    const rows = await store.lookupMany(batch);
    for (const [index, row] of rows.entries()) {
      if (!row.ok) {
        if (!unverified) {
          throw row.error;
        }
        unverified.add(batch[index]!);
        continue;
      }
      if (
        row.value === true ||
        (row.value && ("cleanup" in row.value || "retainedBinding" in row.value))
      ) {
        deleted.add(batch[index]!);
      }
    }
  }
  return deleted;
}

export async function readDeletedTelegramTopics(
  accountId: string,
  chatId: string,
  cfg: OpenClawConfig,
  candidates?: readonly number[],
) {
  const deleted = new Set<number>();
  const direct = !chatId.startsWith("-");
  const botUserId = direct ? resolveTelegramAccountBotId(cfg, accountId, "inspect") : undefined;
  if (direct && !botUserId) {
    return { deleted, botUserId };
  }
  const apiRoot = mergeTelegramAccountConfig(cfg, accountId).apiRoot;
  const prefix = deletionPrefix(accountId, chatId, botUserId, apiRoot);
  if (candidates) {
    const receipts = await readTelegramTopicDeletions(candidates.map((id) => prefix + id));
    return { deleted: new Set(candidates.filter((id) => receipts.has(prefix + id))), botUserId };
  }
  for await (const { key } of deletionEntries(prefix)) {
    deleted.add(Number(key.slice(prefix.length)));
  }
  return { deleted, botUserId };
}

export async function* pendingTelegramTopicRetirements(
  accountId: string,
  chatId: string,
  cacheId: string,
  apiRoot: string | undefined,
) {
  const prefix = deletionPrefix(accountId, chatId, undefined, apiRoot);
  for await (const { key, value } of deletionEntries(prefix)) {
    if (value === true || !("cleanup" in value)) {
      continue;
    }
    for (const saved of value.cleanup.cache) {
      if (saved.cacheId === cacheId && saved.privateTopic) {
        yield { threadId: key.slice(key.lastIndexOf(".") + 1), ...saved.privateTopic };
      }
    }
  }
}

async function* deletionEntries(prefix: string) {
  const store = openTelegramTopicProgress();
  let cursor = prefix;
  const limit = 256;
  for (;;) {
    const page = await store.entriesInKeyRange({
      keyStartInclusive: cursor,
      keyEndExclusive: prefix + "~",
      exclusiveStart: true,
      limit,
    });
    for (const entry of page) {
      cursor = entry.key;
      yield entry;
    }
    if (page.length < limit) {
      return;
    }
  }
}
