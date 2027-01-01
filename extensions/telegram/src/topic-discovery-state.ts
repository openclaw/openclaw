import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { telegramApiEndpointId } from "./api-root.js";
import { getTelegramRuntime } from "./runtime.js";
import type { TelegramRuntime } from "./runtime.types.js";
import { resolveTelegramAccountBotId } from "./token.js";

export type TopicRevisions = { stored: string | null; memory: string | null };

export type TelegramTopicCacheObservation = {
  cacheId: string;
  privateTopic?: TopicRevisions & { owned?: TopicRevisions };
};

export type TelegramTopicCleanup = {
  accountId: string;
  cache: TelegramTopicCacheObservation[];
  bindings?: string[];
};

type DeletionReceipt = true | { cleanup: TelegramTopicCleanup } | { retainedBinding: true };
type TopicProgress = DeletionReceipt | { displayUntil: number } | { registeredTopics: string };

function validCacheObservation(value: unknown, direct: boolean) {
  if (
    !isRecord(value) ||
    typeof value.cacheId !== "string" ||
    !/^[a-f0-9]{16}$/.test(value.cacheId)
  ) {
    return false;
  }
  if (!direct) {
    return value.privateTopic === undefined;
  }
  const revision = (v: unknown) => v === null || (typeof v === "string" && v.length > 0);
  const saved = value.privateTopic;
  const revisions = (pair: unknown) =>
    isRecord(pair) && revision(pair.memory) && revision(pair.stored);
  return (
    isRecord(saved) && revisions(saved) && (saved.owned === undefined || revisions(saved.owned))
  );
}

function validCleanup(cleanup: unknown, direct: boolean): cleanup is TelegramTopicCleanup {
  if (!isRecord(cleanup)) {
    return false;
  }
  const { accountId, cache, bindings } = cleanup;
  return (
    typeof accountId === "string" &&
    accountId.trim().length > 0 &&
    Array.isArray(cache) &&
    cache.length === (direct ? 1 : 2) &&
    cache.every((row) => validCacheObservation(row, direct)) &&
    (direct
      ? Array.isArray(bindings) &&
        bindings.every((id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id))
      : bindings === undefined)
  );
}

// Only an absent key allows another delete. The store decodes JSON without
// checking its shape, so validate every row before using it as a receipt.
function parseDeletionReceipt(key: string, value: unknown): DeletionReceipt | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  const parts = /^deleted\.[a-f0-9]{64}\.(?:([1-9]\d*)\.)?([1-9]\d*)$/.exec(key);
  if (
    parts &&
    Number.isSafeInteger(Number(parts[2])) &&
    (!parts[1] || Number.isSafeInteger(Number(parts[1])))
  ) {
    if (value === true) {
      return true;
    }
    if (isRecord(value) && Object.keys(value).length === 1) {
      if (value.retainedBinding === true) {
        return { retainedBinding: true };
      }
      if (validCleanup(value.cleanup, Boolean(parts[1]))) {
        return { cleanup: value.cleanup };
      }
    }
  }
  return null;
}

export function telegramTopicDeletionReceipt(key: string, value: unknown) {
  const receipt = parseDeletionReceipt(key, value);
  if (receipt === null) {
    throw new Error("Check the saved Telegram deletion record before retrying local cleanup.");
  }
  return receipt;
}

export function openTelegramTopicProgress(
  assertCurrent?: () => void,
  state = getTelegramRuntime().state,
) {
  return state.openKeyedStoreV2<TopicProgress>(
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
  const root = telegramApiEndpointId(apiRoot);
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
  {
    assertCurrent,
    unverified,
    state,
  }: {
    assertCurrent?: () => void;
    unverified?: Set<string>;
    state?: TelegramRuntime["state"];
  } = {},
) {
  const deleted = new Set<string>();
  if (keys.length === 0) {
    return deleted;
  }
  const store = openTelegramTopicProgress(assertCurrent, state);
  const maxLookupKeys = 10_000;
  for (let offset = 0; offset < keys.length; offset += maxLookupKeys) {
    const batch = keys.slice(offset, offset + maxLookupKeys);
    const rows = await store.lookupMany(batch);
    for (const [index, row] of rows.entries()) {
      const key = batch[index]!;
      try {
        if (!row.ok) {
          throw row.error;
        }
        if (telegramTopicDeletionReceipt(key, row.value)) {
          deleted.add(key);
        }
      } catch (error) {
        if (!unverified) {
          throw error;
        }
        unverified.add(key);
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
  const unverified = new Set<number>();
  const direct = !chatId.startsWith("-");
  const botUserId = direct ? resolveTelegramAccountBotId(cfg, accountId, "inspect") : undefined;
  if (direct && !botUserId) {
    return { deleted, unverified, botUserId };
  }
  const apiRoot = mergeTelegramAccountConfig(cfg, accountId).apiRoot;
  const prefix = deletionPrefix(accountId, chatId, botUserId, apiRoot);
  if (candidates) {
    const unknown = new Set<string>();
    const receipts = await readTelegramTopicDeletions(
      candidates.map((id) => prefix + id),
      { unverified: unknown },
    );
    for (const id of candidates) {
      if (unknown.has(prefix + id)) {
        unverified.add(id);
      } else if (receipts.has(prefix + id)) {
        deleted.add(id);
      }
    }
  } else {
    for await (const { key, value } of deletionEntries(prefix)) {
      (value === null ? unverified : deleted).add(Number(key.slice(prefix.length)));
    }
  }
  return { deleted, unverified, botUserId };
}

export async function* pendingTelegramTopicRetirements(
  accountId: string,
  chatId: string,
  cacheId: string,
  apiRoot: string | undefined,
) {
  const prefix = deletionPrefix(accountId, chatId, undefined, apiRoot);
  for await (const { key, value } of deletionEntries(prefix)) {
    if (value === null) {
      yield { threadId: key.slice(key.lastIndexOf(".") + 1), unverified: true as const };
      continue;
    }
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
      // A decoded but damaged row still identifies the address to withhold.
      // Failure to read the range itself must still abort the lookup.
      const value = parseDeletionReceipt(entry.key, entry.value);
      if (value !== undefined) {
        yield { key: entry.key, value };
      }
    }
    if (page.length < limit) {
      return;
    }
  }
}
