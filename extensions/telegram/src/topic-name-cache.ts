import { createHash } from "node:crypto";
import { normalizeAccountId } from "openclaw/plugin-sdk/account-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { resolveTelegramAccountOwnerAgentId } from "./account-owner.js";
import { resolveDefaultTelegramAccountId } from "./accounts.js";
import type { TelegramThreadControl } from "./action-names.js";
import { getTelegramRuntime } from "./runtime.js";

const TELEGRAM_TOPIC_NAME_CACHE_MAX_ENTRIES = 2_048;
const STORE_NAMESPACE_PREFIX = "telegram.topic-name-cache";
const TOPIC_NAME_CACHE_STATE_KEY = Symbol.for("openclaw.telegramTopicNameCacheState");
const DEFAULT_TOPIC_NAME_CACHE_SCOPE = "default";

export type TelegramTopicNameSource = "automatic" | "created" | "explicit" | "quoted";

export function isAutomaticTelegramTopicName(
  name: string | undefined,
  source?: TelegramTopicNameSource,
) {
  // Older sessions have no source. Only Telegram's original placeholder is safe to rename.
  return source === "automatic" || (source === undefined && name === "New Thread");
}

type TopicEntry = {
  name?: string;
  nameSource?: TelegramTopicNameSource;
  creatorUserId?: number;
  iconColor?: number;
  iconCustomEmojiId?: string;
  closed?: boolean;
  hidden?: boolean;
  updatedAt: number;
};

type TopicNameStore = Map<string, TopicEntry>;

type TopicNameStoreState = {
  lastUpdatedAt: number;
  store: TopicNameStore;
  hydratePromise?: Promise<void>;
  persistentStore: PluginStateKeyedStore<TopicEntry, 2>;
};

type TopicNameCacheState = {
  stores: Map<string, TopicNameStoreState>;
};

function cacheKey(chatId: number | string, threadId: number | string): string {
  return `${chatId}:${threadId}`;
}

export function resolveTelegramDirectTopicNameCacheScope(scope: string, accountId: string): string {
  return scope + "\u0000telegram-account:" + accountId;
}

export function resolveTelegramTopicNameCacheScope(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  ownerAgentId?: string;
  direct: boolean;
}): string {
  const accountId = normalizeAccountId(
    params.accountId ?? resolveDefaultTelegramAccountId(params.cfg),
  );
  const scope = resolveStorePath(params.cfg.session?.store, {
    agentId:
      params.ownerAgentId?.trim() ||
      resolveTelegramAccountOwnerAgentId({ cfg: params.cfg, accountId }),
  });
  return params.direct ? resolveTelegramDirectTopicNameCacheScope(scope, accountId) : scope;
}

function resolveTopicNameCacheNamespace(scope: string): string {
  const hash = createHash("sha256").update(scope).digest("hex").slice(0, 16);
  return `${STORE_NAMESPACE_PREFIX}.${hash}`;
}

function evictOldest(store: TopicNameStore): string | undefined {
  if (store.size <= TELEGRAM_TOPIC_NAME_CACHE_MAX_ENTRIES) {
    return undefined;
  }
  let oldestKey: string | undefined;
  let oldestTime = Infinity;
  for (const [key, entry] of store) {
    if (entry.updatedAt < oldestTime) {
      oldestTime = entry.updatedAt;
      oldestKey = key;
    }
  }
  if (oldestKey) {
    store.delete(oldestKey);
  }
  return oldestKey;
}

function isTopicEntry(value: unknown): value is TopicEntry {
  if (!value || typeof value !== "object") {
    return false;
  }
  const entry = value as Partial<TopicEntry>;
  return (
    (entry.name === undefined || (typeof entry.name === "string" && entry.name.length > 0)) &&
    (entry.name !== undefined ||
      typeof entry.iconCustomEmojiId === "string" ||
      typeof entry.closed === "boolean" ||
      typeof entry.hidden === "boolean") &&
    typeof entry.updatedAt === "number" &&
    Number.isFinite(entry.updatedAt)
  );
}

function getTopicStoreState(scope?: string): TopicNameStoreState {
  const state = resolveGlobalSingleton<TopicNameCacheState>(TOPIC_NAME_CACHE_STATE_KEY, () => ({
    stores: new Map(),
  }));
  const stateKey = scope ?? DEFAULT_TOPIC_NAME_CACHE_SCOPE;
  const existing = state.stores.get(stateKey);
  if (existing) {
    return existing;
  }
  const namespace = resolveTopicNameCacheNamespace(stateKey);
  const next: TopicNameStoreState = {
    lastUpdatedAt: 0,
    store: new Map(),
    persistentStore: getTelegramRuntime().state.openKeyedStoreV2<TopicEntry>({
      namespace,
      maxEntries: TELEGRAM_TOPIC_NAME_CACHE_MAX_ENTRIES,
    }),
  };
  state.stores.set(stateKey, next);
  return next;
}

function hydrateTopicStoreState(state: TopicNameStoreState): Promise<void> {
  state.hydratePromise ??= (async () => {
    const entries = await state.persistentStore.entries();
    for (const { key, value } of entries) {
      if (isTopicEntry(value)) {
        state.store.set(key, value);
      }
    }
    state.lastUpdatedAt = Math.max(
      0,
      ...Array.from(state.store.values(), (entry) => entry.updatedAt),
    );
  })().catch((error: unknown) => {
    state.hydratePromise = undefined;
    throw error;
  });
  return state.hydratePromise;
}

function nextUpdatedAt(scope?: string): number {
  const state = getTopicStoreState(scope);
  const now = Date.now();
  state.lastUpdatedAt = now > state.lastUpdatedAt ? now : state.lastUpdatedAt + 1;
  return state.lastUpdatedAt;
}

export async function updateTopicMetadata(
  chatId: number | string,
  threadId: number | string,
  patch: Partial<Omit<TopicEntry, "updatedAt">>,
  scope?: string,
  source: "edit" | "creation" | { generatedFrom: Readonly<TopicEntry> | undefined } = "edit",
): Promise<Readonly<TopicEntry> | undefined> {
  const state = getTopicStoreState(scope);
  await hydrateTopicStoreState(state);
  const key = cacheKey(chatId, threadId);
  const existing = state.store.get(key);
  // A service edit can arrive while a generated rename is in flight.
  // Compare title facts here, before publishing, since reads also advance updatedAt.
  if (
    typeof source === "object" &&
    (source.generatedFrom?.name !== existing?.name ||
      source.generatedFrom?.nameSource !== existing?.nameSource)
  ) {
    return undefined;
  }
  const applyTitle =
    patch.name !== undefined &&
    (source !== "creation" ||
      existing?.name === undefined ||
      (existing.nameSource === "quoted" && patch.nameSource !== "quoted"));
  const changes = {
    ...(patch.iconColor !== undefined ? { iconColor: patch.iconColor } : {}),
    ...(patch.iconCustomEmojiId !== undefined
      ? { iconCustomEmojiId: patch.iconCustomEmojiId }
      : {}),
    ...(patch.closed !== undefined ? { closed: patch.closed } : {}),
    ...(patch.hidden !== undefined ? { hidden: patch.hidden } : {}),
    ...(patch.creatorUserId !== undefined ? { creatorUserId: patch.creatorUserId } : {}),
  };
  const merged: TopicEntry = {
    ...(source === "creation" ? { ...changes, ...existing } : { ...existing, ...changes }),
    ...(applyTitle
      ? {
          name: patch.name,
          nameSource: patch.nameSource ?? (source === "creation" ? "created" : "explicit"),
        }
      : {}),
    updatedAt: nextUpdatedAt(scope),
  };
  if (!isTopicEntry(merged)) {
    return undefined;
  }
  state.store.set(key, merged);
  await state.persistentStore.register(key, merged);
  const evictedKey = evictOldest(state.store);
  if (evictedKey) {
    await state.persistentStore.delete(evictedKey);
  }
  return merged;
}

export async function getTopicMetadata(
  chatId: number | string,
  threadId: number | string,
  scope?: string,
): Promise<Readonly<TopicEntry> | undefined> {
  const state = getTopicStoreState(scope);
  await hydrateTopicStoreState(state);
  const key = cacheKey(chatId, threadId);
  const entry = state.store.get(key);
  if (entry) {
    entry.updatedAt = nextUpdatedAt(scope);
    await state.persistentStore.register(key, entry);
    if (entry.iconCustomEmojiId === "") {
      const { iconCustomEmojiId: _cleared, ...topic } = entry;
      return topic;
    }
  }
  return entry;
}

export const topicControlMetadata = {
  "thread-close": { closed: true },
  "thread-reopen": { closed: false, hidden: false },
  "thread-hide": { closed: true, hidden: true },
  "thread-unhide": { closed: true, hidden: false },
} as const satisfies Record<TelegramThreadControl, Partial<Pick<TopicEntry, "closed" | "hidden">>>;

export async function recordTopicCreation(
  chatId: number | string,
  threadId: number | string,
  creation: Omit<TopicEntry, "updatedAt" | "closed"> & { name: string },
  scope?: string,
): Promise<void> {
  await updateTopicMetadata(chatId, threadId, { ...creation, closed: false }, scope, "creation");
}
