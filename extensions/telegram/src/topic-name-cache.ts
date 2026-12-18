import { createHash } from "node:crypto";
import { normalizeAccountId } from "openclaw/plugin-sdk/account-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { runQueuedStoreWrite, type StoreWriterQueue } from "openclaw/plugin-sdk/sqlite-runtime";
import { resolveTelegramAccountOwnerAgentId } from "./account-owner.js";
import { resolveDefaultTelegramAccountId } from "./accounts.js";
import type { TelegramThreadControl } from "./action-names.js";
import { getTelegramRuntime } from "./runtime.js";
import type { TelegramThreadSpec } from "./thread-spec.js";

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
  observedAt?: number;
  updatedAt: number;
};

type TopicNameStore = Map<string, TopicEntry>;

type TopicNameStoreState = {
  lastUpdatedAt: number;
  store: TopicNameStore;
  writes: Map<string, StoreWriterQueue>;
  hydratePromise?: Promise<void>;
  persistentStore: PluginStateKeyedStore<TopicEntry, 2>;
};

type TopicNameCacheState = {
  stores: Map<string, TopicNameStoreState>;
};

function cacheKey(chatId: number | string, threadId: number | string, inbox = false): string {
  // Inbox topics and forum topics have independent IDs. Preserve the original
  // forum and DM keys so an upgrade cannot copy their labels into an inbox.
  return inbox ? `${chatId}:direct-topic:${threadId}` : `${chatId}:${threadId}`;
}

const ACCOUNT_SCOPE_SEPARATOR = "\u0000telegram-account:";

export function resolveTelegramAccountTopicCacheScope(scope: string, accountId: string): string {
  return scope + ACCOUNT_SCOPE_SEPARATOR + accountId;
}

function telegramForumCreatorScope(chatId: number | string, scope?: string) {
  if (!scope || !String(chatId).startsWith("-")) {
    return undefined;
  }
  const split = scope.indexOf(ACCOUNT_SCOPE_SEPARATOR);
  return split > 0 ? scope.slice(0, split) : undefined;
}

export function resolveTelegramTopicNameCacheScope(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  ownerAgentId?: string;
  defaultAgentId?: string;
}): string {
  const accountId = normalizeAccountId(
    params.accountId ?? resolveDefaultTelegramAccountId(params.cfg),
  );
  const scope = resolveStorePath(params.cfg.session?.store, {
    agentId:
      params.ownerAgentId?.trim() ||
      resolveTelegramAccountOwnerAgentId({
        cfg: params.cfg,
        accountId,
        defaultAgentId: params.defaultAgentId,
      }),
  });
  return resolveTelegramAccountTopicCacheScope(scope, accountId);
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
    (entry.observedAt === undefined ||
      (Number.isSafeInteger(entry.observedAt) && entry.observedAt > 0)) &&
    (entry.name !== undefined ||
      entry.observedAt !== undefined ||
      (entry.creatorUserId !== undefined &&
        Number.isSafeInteger(entry.creatorUserId) &&
        entry.creatorUserId > 0) ||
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
    writes: new Map(),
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

function writeTopicStore<T>(
  scope: string | undefined,
  write: (state: TopicNameStoreState) => Promise<T>,
) {
  const state = getTopicStoreState(scope);
  return runQueuedStoreWrite({
    queues: state.writes,
    storePath: scope ?? DEFAULT_TOPIC_NAME_CACHE_SCOPE,
    label: "telegram topic metadata",
    fn: async () => {
      await hydrateTopicStoreState(state);
      return write(state);
    },
  });
}

function nextUpdatedAt(state: TopicNameStoreState): number {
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
  observation?: "observe" | "direct-messages",
): Promise<Readonly<TopicEntry> | undefined> {
  return writeTopicStore(scope, async (state) => {
    const key = cacheKey(chatId, threadId, observation === "direct-messages");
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
      ...(observation ? { observedAt: Date.now() } : {}),
      ...(applyTitle
        ? {
            name: patch.name,
            nameSource: patch.nameSource ?? (source === "creation" ? "created" : "explicit"),
          }
        : {}),
      updatedAt: nextUpdatedAt(state),
    };
    if (!isTopicEntry(merged)) {
      return undefined;
    }
    const publish = () => {
      state.store.set(key, merged);
      return evictOldest(state.store);
    };
    try {
      await state.persistentStore.register(key, merged);
    } catch (error) {
      if (
        applyTitle ||
        patch.iconCustomEmojiId !== undefined ||
        patch.closed !== undefined ||
        patch.hidden !== undefined
      ) {
        publish();
      }
      throw error;
    }
    const evictedKey = publish();
    if (evictedKey) {
      await state.persistentStore.delete(evictedKey);
    }
    return merged;
  });
}

export async function readTelegramSessionTopic(
  chatId: string,
  threadId: number,
  scope: string,
  kind: TelegramThreadSpec["scope"],
): Promise<Readonly<TopicEntry> | undefined> {
  const key = cacheKey(chatId, threadId, kind === "direct-messages");
  try {
    const state = getTopicStoreState(scope);
    if (state.hydratePromise) {
      await state.hydratePromise;
      return state.store.get(key);
    }
    const entry = await state.persistentStore.lookup(key);
    return isTopicEntry(entry) ? entry : undefined;
  } catch {
    logVerbose("telegram: current topic metadata unavailable");
    return undefined;
  }
}

export async function readTelegramTopicSnapshot(
  chatId: string,
  scope: string,
  kind?: TelegramThreadSpec["scope"],
) {
  const state = getTopicStoreState(scope);
  await hydrateTopicStoreState(state);
  const prefix = cacheKey(chatId, "", kind === "direct-messages");
  const entries = new Map<number, Readonly<TopicEntry>>();
  for (const [key, entry] of state.store) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    const topicId = Number(key.slice(prefix.length));
    if (Number.isSafeInteger(topicId) && topicId > 0 && key === prefix + topicId) {
      entries.set(topicId, { ...entry });
    }
  }
  return entries;
}

export async function observeTelegramTopic(params: {
  cfg: OpenClawConfig;
  defaultAgentId?: string;
  accountId: string;
  chatId: string | number;
  thread: TelegramThreadSpec;
  isDmTopic?: boolean;
}) {
  const { id, scope: kind } = params.thread;
  // A private reply chain can also carry a numeric thread ID.
  if (id == null || kind === "none" || (kind === "dm" && !params.isDmTopic)) {
    return;
  }
  try {
    const scope = resolveTelegramTopicNameCacheScope({
      cfg: params.cfg,
      accountId: params.accountId,
      defaultAgentId: params.defaultAgentId,
    });
    await updateTopicMetadata(
      params.chatId,
      id,
      {},
      scope,
      "edit",
      kind === "direct-messages" ? kind : "observe",
    );
  } catch (error) {
    logVerbose(`telegram: could not record the confirmed topic: ${String(error)}`);
  }
}

export async function getTopicMetadata(
  chatId: number | string,
  threadId: number | string,
  scope?: string,
  observation?: "observe",
): Promise<Readonly<TopicEntry> | undefined> {
  const key = cacheKey(chatId, threadId);
  const owner = telegramForumCreatorScope(chatId, scope);
  const read = async (keyScope: string | undefined, kind: "creator" | "observe" | "known") => {
    let state: TopicNameStoreState;
    try {
      state = getTopicStoreState(keyScope);
      await hydrateTopicStoreState(state);
    } catch (error) {
      if (kind === "creator" || (kind === "known" && !owner)) {
        throw error;
      }
      logVerbose(`telegram: could not read topic observations: ${String(error)}`);
      return undefined;
    }
    const cached = state.store.get(key);
    if (
      (kind === "creator" && cached?.creatorUserId === undefined) ||
      (kind === "known" && !cached)
    ) {
      return undefined;
    }
    try {
      const observed = kind === "observe" ? kind : undefined;
      return await updateTopicMetadata(chatId, threadId, {}, keyScope, "edit", observed);
    } catch (error) {
      logVerbose(`telegram: could not refresh topic metadata: ${String(error)}`);
      return state.store.get(key);
    }
  };
  const creator = owner ? await read(owner, "creator") : undefined;
  const topic = await read(scope, observation ?? "known");
  const entry =
    creator?.creatorUserId !== undefined
      ? { updatedAt: creator.updatedAt, ...topic, creatorUserId: creator.creatorUserId }
      : topic;
  if (entry?.iconCustomEmojiId === "") {
    const { iconCustomEmojiId: _cleared, ...visible } = entry;
    return visible;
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
  scope: string | undefined,
  origin: "inbound" | "outbound",
): Promise<void> {
  const owner = telegramForumCreatorScope(chatId, scope);
  const { creatorUserId, ...metadata } = creation;
  const recordDetails = () =>
    updateTopicMetadata(
      chatId,
      threadId,
      { ...(owner ? metadata : creation), closed: false },
      scope,
      "creation",
      origin === "outbound" ? "observe" : undefined,
    );
  if (owner && creatorUserId !== undefined) {
    const creator = updateTopicMetadata(chatId, threadId, { creatorUserId }, owner, "creation");
    if (origin === "outbound") {
      try {
        await creator;
      } finally {
        await recordDetails();
      }
      return;
    }
    await creator;
  }
  try {
    await recordDetails();
  } catch (error) {
    if (!owner || origin === "outbound") {
      throw error;
    }
    logVerbose(`telegram: could not cache inbound topic details: ${String(error)}`);
  }
}
