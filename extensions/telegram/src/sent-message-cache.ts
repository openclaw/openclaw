import { createHash } from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-paths";
import { resolveTelegramAccountOwnerAgentId } from "./account-owner.js";
import { getTelegramRuntime } from "./runtime.js";

const TTL_MS = 24 * 60 * 60 * 1000;
const TELEGRAM_SENT_MESSAGE_CACHE_NAMESPACE = "telegram.sent-messages";
const TELEGRAM_SENT_MESSAGE_CACHE_MAX_ENTRIES = 10_000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const TELEGRAM_SENT_MESSAGES_STATE_KEY = Symbol.for("openclaw.telegramSentMessagesState");

type PersistedSentMessage = {
  scopeKey: string;
  chatId: string;
  messageId: string;
  timestamp: number;
};

type SentMessageConfig = Pick<OpenClawConfig, "agents" | "bindings" | "channels" | "session">;
type SentMessageStore = Map<string, Map<string, number>>;
type SentMessagePersistentStore = PluginStateKeyedStore<PersistedSentMessage>;

type SentMessageBucket = {
  store: SentMessageStore;
  nextCleanupAt: number;
};

type SentMessageState = {
  bucketsByScope: Map<string, Promise<SentMessageBucket> | SentMessageBucket>;
};

function openSentMessageStore(): SentMessagePersistentStore {
  return getTelegramRuntime().state.openKeyedStore<PersistedSentMessage>({
    namespace: TELEGRAM_SENT_MESSAGE_CACHE_NAMESPACE,
    maxEntries: TELEGRAM_SENT_MESSAGE_CACHE_MAX_ENTRIES,
  });
}

function cleanupExpired(
  store: SentMessageStore,
  scopeKey: string,
  entry: Map<string, number>,
  now: number,
): void {
  for (const [id, timestamp] of entry) {
    if (now - timestamp >= TTL_MS) {
      entry.delete(id);
    }
  }
  if (entry.size === 0) {
    store.delete(scopeKey);
  }
}

async function readPersistedSentMessages(scopeKey: string, store: SentMessageStore): Promise<void> {
  const now = Date.now();
  for (const entry of await openSentMessageStore().entries()) {
    if (entry.value.scopeKey !== scopeKey || now - entry.value.timestamp > TTL_MS) {
      continue;
    }
    const messages = store.get(entry.value.chatId) ?? new Map<string, number>();
    store.set(entry.value.chatId, messages);
    messages.set(
      entry.value.messageId,
      Math.max(messages.get(entry.value.messageId) ?? 0, entry.value.timestamp),
    );
  }
}

type SentMessageOwner = { accountId?: string; agentId?: string };

function resolveSentMessageScopeKey(cfg?: SentMessageConfig, owner?: SentMessageOwner): string {
  const agentId =
    owner?.agentId?.trim() ||
    (cfg
      ? resolveTelegramAccountOwnerAgentId({
          cfg,
          accountId: owner?.accountId,
        })
      : "main");
  const storePath = resolveStorePath(cfg?.session?.store, { agentId });
  return createHash("sha256").update(storePath, "utf8").digest("hex").slice(0, 24);
}

function getSentMessageBucket(scopeKey: string): Promise<SentMessageBucket> {
  const state = resolveGlobalSingleton<SentMessageState>(TELEGRAM_SENT_MESSAGES_STATE_KEY, () => ({
    bucketsByScope: new Map(),
  }));
  const existing = state.bucketsByScope.get(scopeKey);
  if (existing instanceof Promise) {
    return existing;
  }
  const bucket = existing ?? {
    store: new Map<string, Map<string, number>>(),
    nextCleanupAt: Date.now() + CLEANUP_INTERVAL_MS,
  };
  const ready = readPersistedSentMessages(scopeKey, bucket.store).then(
    () => bucket,
    (error: unknown) => {
      state.bucketsByScope.set(scopeKey, bucket);
      logVerbose(`telegram: failed to read sent-message cache: ${String(error)}`);
      return bucket;
    },
  );
  state.bucketsByScope.set(scopeKey, ready);
  return ready;
}

async function persistSentMessage(
  scopeKey: string,
  chatId: string,
  messageId: string,
  timestamp: number,
): Promise<void> {
  try {
    await openSentMessageStore().register(
      createHash("sha256")
        .update(`${scopeKey}\0${chatId}\0${messageId}`, "utf8")
        .digest("hex")
        .slice(0, 32),
      { scopeKey, chatId, messageId, timestamp },
      { ttlMs: TTL_MS },
    );
  } catch (error) {
    logVerbose(`telegram: failed to persist sent-message cache: ${String(error)}`);
  }
}

export async function recordSentMessage(
  chatId: number | string,
  messageId: number,
  cfg?: SentMessageConfig,
  owner?: SentMessageOwner,
): Promise<void> {
  const scopeKey = String(chatId);
  const idKey = String(messageId);
  const now = Date.now();
  const cacheScopeKey = resolveSentMessageScopeKey(cfg, owner);
  const bucketTask = getSentMessageBucket(cacheScopeKey);
  const persistence = persistSentMessage(cacheScopeKey, scopeKey, idKey, now);
  const bucket = await bucketTask;
  const { store } = bucket;
  const entry = store.get(scopeKey) ?? new Map<string, number>();
  store.set(scopeKey, entry);
  entry.set(idKey, now);
  if (now >= bucket.nextCleanupAt) {
    for (const [entryScopeKey, messages] of store) {
      cleanupExpired(store, entryScopeKey, messages, now);
    }
    bucket.nextCleanupAt = now + CLEANUP_INTERVAL_MS;
  }
  await persistence;
}

export async function wasSentByBot(
  chatId: number | string,
  messageId: number,
  cfg?: SentMessageConfig,
  owner?: SentMessageOwner,
): Promise<boolean> {
  const scopeKey = String(chatId);
  const idKey = String(messageId);
  const { store } = await getSentMessageBucket(resolveSentMessageScopeKey(cfg, owner));
  const entry = store.get(scopeKey);
  if (!entry) {
    return false;
  }
  cleanupExpired(store, scopeKey, entry, Date.now());
  return entry.has(idKey);
}
