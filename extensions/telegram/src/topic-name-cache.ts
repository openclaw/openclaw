import { createHash, randomUUID } from "node:crypto";
import { normalizeAccountId } from "openclaw/plugin-sdk/account-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { runQueuedStoreWrite, type StoreWriterQueue } from "openclaw/plugin-sdk/sqlite-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { TelegramTopicNameOperations } from "../topic-name-operation-api.js";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { resolveTelegramAccountOwnerAgentId } from "./account-owner.js";
import { resolveDefaultTelegramAccountId } from "./accounts.js";
import type { TelegramThreadControl } from "./action-names.js";
import { isTelegramApiEndpointId, telegramApiEndpointId } from "./api-root.js";
import { getTelegramRuntime } from "./runtime.js";
import type { TelegramThreadSpec } from "./thread-spec.js";
import { resolveTelegramAccountBotId } from "./token.js";
import {
  pendingTelegramTopicRetirements,
  type TelegramTopicCacheObservation,
  type TopicRevisions,
} from "./topic-discovery-state.js";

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
  botUserId?: number;
  observedByBotId?: number;
  topicEndpoint?: string;
  contentRevision?: string;
  updatedAt: number;
};

type TopicDetails = Omit<
  TopicEntry,
  "updatedAt" | "contentRevision" | "topicEndpoint" | "botUserId" | "observedByBotId"
>;
export type CachedTopic = TopicEntry & { retiredOn?: string[] };
// Keep a damaged key occupied so a lookup cannot fall through to an older
// private title. Healthy topics in the same namespace remain readable.
type TopicNameStore = Map<string, CachedTopic | undefined>;

type AccountTopicScope = {
  accountId: string;
  apiRoot?: string;
  topicEndpoint: string;
  accountScope: string;
  cacheId: string;
  owner: string;
  botUserId?: number;
};
export type TelegramTopicCacheScope = string | AccountTopicScope;

function contentRevision(entry?: TopicEntry) {
  return entry ? (entry.contentRevision ?? String(entry.updatedAt)) : null;
}

type TopicNameStoreState = {
  cacheId: string;
  lastUpdatedAt: number;
  store: TopicNameStore;
  writes: Map<string, StoreWriterQueue>;
  hydratePromise?: Promise<void>;
  persistentStore: PluginStateKeyedStore<CachedTopic, 2>;
};

type TopicNameCacheState = {
  stores: Map<string, TopicNameStoreState>;
};

function cacheKey(chatId: number | string, threadId: number | string, inbox = false): string {
  // Inbox topics and forum topics have independent IDs. Preserve the original
  // forum and DM keys so an upgrade cannot copy their labels into an inbox.
  return inbox ? `${chatId}:direct-topic:${threadId}` : `${chatId}:${threadId}`;
}

// A cache namespace can outlive both a token and a Bot API root change.
// Forum titles and creators are shared by bots on one root. Private topics are not.
function ownedKey(
  key: string,
  scope?: string | Pick<AccountTopicScope, "topicEndpoint" | "botUserId">,
) {
  if (typeof scope !== "object") {
    return key;
  }
  const bot = !key.startsWith("-") && scope.botUserId ? "." + scope.botUserId : "";
  return scope.topicEndpoint + bot + "/" + key;
}

function knownKey(store: TopicNameStore, key: string, scope?: TelegramTopicCacheScope) {
  const owned = ownedKey(key, scope);
  return store.has(owned) ? owned : key;
}

const ACCOUNT_SCOPE_SEPARATOR = "\u0000telegram-account:";

export function resolveTelegramAccountTopicCacheScope(scope: string, accountId: string): string {
  return scope + ACCOUNT_SCOPE_SEPARATOR + accountId;
}

function telegramForumCreatorScope(chatId: number | string, scope?: TelegramTopicCacheScope) {
  if (!scope || !String(chatId).startsWith("-")) {
    return undefined;
  }
  if (typeof scope !== "string") {
    return { ...scope, cacheId: topicCacheId(scope.owner) };
  }
  const split = scope.indexOf(ACCOUNT_SCOPE_SEPARATOR);
  return split > 0 ? scope.slice(0, split) : undefined;
}

export function resolveTelegramTopicNameCacheScope(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  ownerAgentId?: string;
  defaultAgentId?: string;
  botUserId?: number;
}): AccountTopicScope {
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
  const accountScope = resolveTelegramAccountTopicCacheScope(scope, accountId);
  const apiRoot = mergeTelegramAccountConfig(params.cfg, accountId).apiRoot;
  return {
    accountId,
    apiRoot,
    topicEndpoint: telegramApiEndpointId(apiRoot),
    accountScope,
    cacheId: topicCacheId(accountScope),
    owner: scope,
    botUserId:
      "botUserId" in params
        ? params.botUserId
        : resolveTelegramAccountBotId(params.cfg, accountId, "strict"),
  };
}

function topicCacheId(scope: string | TelegramTopicCacheObservation): string {
  return typeof scope === "string"
    ? createHash("sha256").update(scope).digest("hex").slice(0, 16)
    : scope.cacheId;
}

function evictOldest(store: TopicNameStore): string | undefined {
  if (store.size <= TELEGRAM_TOPIC_NAME_CACHE_MAX_ENTRIES) {
    return undefined;
  }
  let oldestKey: string | undefined;
  let oldestTime = Infinity;
  for (const [key, entry] of store) {
    const time = entry?.updatedAt ?? 0;
    if (time < oldestTime) {
      oldestTime = time;
      oldestKey = key;
    }
  }
  if (oldestKey) {
    store.delete(oldestKey);
  }
  return oldestKey;
}

function isTopicEntry(value: unknown): value is TopicEntry {
  if (!isRecord(value)) {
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

function storedTopic(value: CachedTopic | undefined) {
  if (!isTopicEntry(value)) {
    return undefined;
  }
  const validBot = (id?: number) => id === undefined || (Number.isSafeInteger(id) && id > 0);
  if (
    !validBot(value.botUserId) ||
    !validBot(value.observedByBotId) ||
    (value.botUserId !== undefined && value.observedByBotId !== undefined) ||
    (value.topicEndpoint !== undefined && !isTelegramApiEndpointId(value.topicEndpoint)) ||
    (value.retiredOn !== undefined &&
      (!Array.isArray(value.retiredOn) || !value.retiredOn.every(isTelegramApiEndpointId))) ||
    (value.contentRevision !== undefined &&
      (typeof value.contentRevision !== "string" || !value.contentRevision))
  ) {
    return undefined;
  }
  return value;
}

function getTopicStoreState(scope?: string | TelegramTopicCacheObservation): TopicNameStoreState {
  const state = resolveGlobalSingleton<TopicNameCacheState>(TOPIC_NAME_CACHE_STATE_KEY, () => ({
    stores: new Map(),
  }));
  // Key both the writer queue and retries by the same namespace. A bot may move
  // to a different agent's store while a deletion is awaiting cleanup.
  const cacheId = topicCacheId(scope ?? DEFAULT_TOPIC_NAME_CACHE_SCOPE);
  const existing = state.stores.get(cacheId);
  if (existing) {
    return existing;
  }
  const next: TopicNameStoreState = {
    cacheId,
    lastUpdatedAt: 0,
    store: new Map(),
    writes: new Map(),
    persistentStore: getTelegramRuntime().state.openKeyedStoreV2<CachedTopic>({
      namespace: `${STORE_NAMESPACE_PREFIX}.${cacheId}`,
      maxEntries: TELEGRAM_TOPIC_NAME_CACHE_MAX_ENTRIES,
    }),
  };
  state.stores.set(cacheId, next);
  return next;
}

function hydrateTopicStoreState(state: TopicNameStoreState): Promise<void> {
  state.hydratePromise ??= (async () => {
    const entries = await state.persistentStore.entries();
    for (const { key, value } of entries) {
      state.store.set(key, storedTopic(value));
    }
    state.lastUpdatedAt = Math.max(
      0,
      ...Array.from(state.store.values(), (entry) => entry?.updatedAt ?? 0),
    );
  })().catch((error: unknown) => {
    state.hydratePromise = undefined;
    throw error;
  });
  return state.hydratePromise;
}

function writeTopicStore<T>(
  scope: string | TelegramTopicCacheObservation | undefined,
  write: (state: TopicNameStoreState) => Promise<T>,
) {
  const state = getTopicStoreState(scope);
  return runQueuedStoreWrite({
    queues: state.writes,
    storePath: state.cacheId,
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

// Older private names have no endpoint attribution. Hide only the revision
// retired on this endpoint, even if several roots share the cache.
function retiredHere(entry: CachedTopic, scope?: TelegramTopicCacheScope) {
  return (
    entry.retiredOn?.some(
      (endpoint) => typeof scope !== "object" || endpoint === scope.topicEndpoint,
    ) ?? false
  );
}

function retireForEndpoint(row: CachedTopic, endpoint: string) {
  return { ...row, retiredOn: [...(row.retiredOn ?? []), endpoint] };
}

function unattributed(entry: CachedTopic | undefined) {
  return entry !== undefined && entry.botUserId === undefined;
}

async function pendingRetirements(
  state: Pick<TopicNameStoreState, "store" | "cacheId">,
  scope: TelegramTopicCacheScope | undefined,
  chatId: string,
  key?: string,
) {
  if (typeof scope !== "object" || chatId.startsWith("-")) {
    return undefined;
  }
  const pending = (entry?: CachedTopic) =>
    entry && unattributed(entry) && !retiredHere(entry, scope) && sameTopicEndpoint(entry, scope);
  const hasPending = () => {
    if (key) {
      return pending(state.store.get(key));
    }
    const prefix = cacheKey(chatId, "");
    const owned = ownedKey(prefix, scope);
    for (const [id, entry] of state.store) {
      if ((id.startsWith(prefix) || id.startsWith(owned)) && pending(entry)) {
        return true;
      }
    }
    return false;
  };
  if (!hasPending()) {
    return undefined;
  }
  // A receipt can commit before cleanup. Never publish a pending decision
  // into the shared cache, where it would also suppress other API roots.
  const hidden = new Set<string>();
  for await (const saved of pendingTelegramTopicRetirements(
    scope.accountId,
    chatId,
    state.cacheId,
    scope.apiRoot,
  )) {
    const address = cacheKey(chatId, saved.threadId);
    const id = knownKey(state.store, address, scope);
    const entry = state.store.get(id);
    if (!pending(entry)) {
      continue;
    }
    const revision = contentRevision(entry);
    // A legacy name can now be visible only in its observing bot's row.
    // Match the revision at that exact key, including before cleanup resumes.
    const snapshot = "unverified" in saved ? undefined : id === address ? saved : saved.owned;
    if ("unverified" in saved || revision === snapshot?.stored || revision === snapshot?.memory) {
      hidden.add(id);
    }
  }
  return hidden;
}

function topicObservationOwner(entry?: TopicEntry) {
  return entry?.botUserId ?? entry?.observedByBotId;
}

function sameTopicEndpoint(entry: TopicEntry, scope?: TelegramTopicCacheScope) {
  return (
    typeof scope !== "object" ||
    entry.topicEndpoint === undefined ||
    entry.topicEndpoint === scope.topicEndpoint
  );
}

function topicForBot(entry: CachedTopic | undefined, scope?: TelegramTopicCacheScope) {
  if (entry && (retiredHere(entry, scope) || !sameTopicEndpoint(entry, scope))) {
    return undefined;
  }
  const botUserId = typeof scope === "object" ? scope.botUserId : undefined;
  const owner = topicObservationOwner(entry);
  return botUserId && owner && owner !== botUserId ? undefined : entry;
}

export async function updateTopicMetadata(
  chatId: number | string,
  threadId: number | string,
  patch: Partial<TopicDetails>,
  scope?: TelegramTopicCacheScope,
  source:
    | "edit"
    | "creation"
    | { generatedFrom: Readonly<TopicEntry> | undefined; isCurrentBot: () => boolean } = "edit",
  observation?: "observe" | "direct-messages",
): Promise<Readonly<TopicEntry> | undefined> {
  return writeTopicStore(scope, async (state) => {
    const key = cacheKey(chatId, threadId, observation === "direct-messages");
    const priorKey = knownKey(state.store, key, scope);
    const direct = !String(chatId).startsWith("-");
    const botUserId = direct && typeof scope === "object" ? scope.botUserId : undefined;
    const hidden = await pendingRetirements(state, scope, String(chatId), priorKey);
    const previous = state.store.get(priorKey);
    const existing = hidden?.has(priorKey) ? undefined : topicForBot(previous, scope);
    const writesDetails = Object.keys(patch).length > 0;
    // A confirmed observation can start an unnamed record for the replacement.
    // Passive reads and late generated labels must leave the other bot's row alone.
    if (previous && !existing && (typeof source === "object" || (!writesDetails && !observation))) {
      return undefined;
    }
    // A rename can wait behind other writers. Check the receiving bot and its
    // title here. Other bots and API roots may have the same numeric address.
    if (
      typeof source === "object" &&
      (!source.isCurrentBot() ||
        source.generatedFrom?.name !== existing?.name ||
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
    // Passive touches preserve the legacy key. New activity and edits belong
    // to the receiving endpoint, even if the earlier title stays visible.
    if (typeof scope === "object" && (!existing || writesDetails || observation)) {
      merged.topicEndpoint = scope.topicEndpoint;
    }
    // Reads refresh the eviction timestamp. A pending private delete must survive
    // those touches, but never clear a later observation at the same address.
    const privateWrite = botUserId && (observation || writesDetails);
    if (direct) {
      if (privateWrite) {
        if (existing?.name && !existing.botUserId && !applyTitle) {
          // A new message identifies the observing bot, not the author of a
          // pre-upgrade name. Scope its activity without granting delete ownership.
          merged.observedByBotId = botUserId;
        } else {
          merged.botUserId = botUserId;
          delete merged.observedByBotId;
        }
      }
      merged.contentRevision =
        existing && !observation && !writesDetails
          ? (existing.contentRevision ?? String(existing.updatedAt))
          : randomUUID();
    }
    if (!isTopicEntry(merged)) {
      return undefined;
    }
    // Never relocate an older name on a passive read. A later explicit label
    // wins for this owner while retaining the original for other roots.
    const target = merged.topicEndpoint ? ownedKey(key, scope) : key;
    const publish = () => {
      state.store.set(target, merged);
      return evictOldest(state.store);
    };
    // The first scoped write can be an explicit edit. Retire the old key on
    // this endpoint even when the new title already has a verified owner.
    if (privateWrite && priorKey === key && existing && unattributed(existing)) {
      const store = state.persistentStore;
      if (!store.createOperation || !merged.topicEndpoint) {
        throw new Error("Updating a legacy Telegram topic requires worker state operations.");
      }
      const retired = retireForEndpoint(existing, merged.topicEndpoint);
      const operation = store.createOperation<TelegramTopicNameOperations>([store], {
        moduleName: "topic-name-operation-api.js",
        exportName: "executeTelegramTopicNameOperation",
      });
      const { value } = await operation.execute(
        {
          type: "observeLegacy",
          input: {
            key,
            target,
            previous: existing,
            observed: merged,
            retiredOn: retired.retiredOn,
          },
        },
        { writeStores: [0] },
      );
      if (value === "changed") {
        throw new Error("Telegram topic changed. Reload the account and check the current name.");
      }
      state.store.set(key, retired);
    } else {
      try {
        await state.persistentStore.register(target, merged);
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
    }
    const evictedKey = publish();
    if (evictedKey) {
      await state.persistentStore.delete(evictedKey);
    }
    return merged;
  });
}

function topicForListing(
  record: CachedTopic | undefined,
  scope: TelegramTopicCacheScope,
  kind?: TelegramThreadSpec["scope"],
): Readonly<TopicEntry> | undefined {
  const entry = topicForBot(record, scope);
  if (!entry || kind !== "dm" || typeof scope === "string" || entry.botUserId === scope.botUserId) {
    return entry;
  }
  // Activity under this bot confirms the address, but cannot attribute a pre-upgrade title.
  if (entry.observedByBotId === scope.botUserId && entry.observedAt) {
    return { updatedAt: entry.updatedAt, observedAt: entry.observedAt };
  }
  return undefined;
}

export async function readTelegramSessionTopic(
  chatId: string,
  threadId: number,
  scope: AccountTopicScope,
  kind: TelegramThreadSpec["scope"],
): Promise<Readonly<TopicEntry> | undefined> {
  if (kind === "dm" && !scope.botUserId) {
    return undefined;
  }
  const address = cacheKey(chatId, threadId, kind === "direct-messages");
  let store: TopicNameStore;
  let key: string;
  try {
    const state = getTopicStoreState(scope);
    if (state.hydratePromise) {
      await state.hydratePromise;
      store = state.store;
    } else {
      const keys = [ownedKey(address, scope), address];
      store = new Map();
      const rows = await state.persistentStore.lookupMany(keys);
      for (const [index, row] of rows.entries()) {
        if (!row.ok) {
          throw row.error;
        }
        if (row.value !== undefined) {
          store.set(keys[index]!, storedTopic(row.value));
          break;
        }
      }
    }
    key = knownKey(store, address, scope);
    const hidden = await pendingRetirements({ store, cacheId: scope.cacheId }, scope, chatId, key);
    if (hidden?.has(key)) {
      return undefined;
    }
  } catch {
    logVerbose("telegram: current topic metadata unavailable");
    return undefined;
  }
  return topicForListing(store.get(key), scope, kind);
}

export async function readTelegramTopicSnapshot(
  chatId: string,
  scope: TelegramTopicCacheScope,
  kind?: TelegramThreadSpec["scope"],
) {
  const entries = new Map<number, Readonly<TopicEntry>>();
  // A configured private address can be listed without a credential. Its observed
  // title and activity belong to a specific bot and must wait for that identity.
  if (kind === "dm" && typeof scope === "object" && !scope.botUserId) {
    return entries;
  }
  const state = getTopicStoreState(scope);
  await hydrateTopicStoreState(state);
  const hidden = await pendingRetirements(state, scope, chatId);
  const address = cacheKey(chatId, "", kind === "direct-messages");
  const owned = ownedKey(address, scope);
  for (const [key, entry] of state.store) {
    const prefix = key.startsWith(owned) ? owned : address;
    if (!key.startsWith(prefix) || hidden?.has(key)) {
      continue;
    }
    // Prefer an attributed row regardless of iteration or hydration order.
    if (prefix !== owned && state.store.has(ownedKey(key, scope))) {
      continue;
    }
    const topicId = Number(key.slice(prefix.length));
    if (!Number.isSafeInteger(topicId) || topicId <= 0 || key !== prefix + topicId) {
      continue;
    }
    const topic = topicForListing(entry, scope, kind);
    if (topic) {
      entries.set(topicId, { ...topic });
    }
  }
  return entries;
}

export async function observeTelegramTopic(params: {
  cfg: OpenClawConfig;
  defaultAgentId?: string;
  accountId: string;
  botUserId?: number;
  chatId: string | number;
  thread: TelegramThreadSpec;
  explicitBotUserId?: number;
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
      ...(params.explicitBotUserId !== undefined ? { botUserId: params.explicitBotUserId } : {}),
    });
    // A send can finish after the configured bot changed. Its private topic ID
    // belongs to the sending bot, even if the account ID still matches.
    if (
      !String(params.chatId).startsWith("-") &&
      params.botUserId !== undefined &&
      params.botUserId !== scope.botUserId
    ) {
      return;
    }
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

export async function observeTelegramTopicForDeletion(
  chatId: string,
  threadId: number,
  scope: AccountTopicScope,
): Promise<TelegramTopicCacheObservation[]> {
  // A forum stores the name per account and the creator per store. Capture both
  // namespaces before dispatch so recovery never follows a moved session store.
  const owner = telegramForumCreatorScope(chatId, scope);
  if (owner) {
    return [scope, owner].map((target) => ({ cacheId: topicCacheId(target) }));
  }
  const observation = await writeTopicStore(scope, async (state) => {
    const key = cacheKey(chatId, threadId);
    // A failed write can leave newer details in memory. Snapshot each copy
    // independently and never use the current token to claim an unowned row.
    const revision = (entry?: TopicEntry) => {
      if (entry && !sameTopicEndpoint(entry, scope)) {
        return null;
      }
      const observedBot = topicObservationOwner(entry);
      return observedBot === undefined || observedBot === scope.botUserId
        ? contentRevision(entry)
        : null;
    };
    const capture = async (address: string) => ({
      stored: revision(storedTopic((await state.persistentStore.observe(address)).value)),
      memory: revision(state.store.get(address)),
    });
    return {
      cacheId: state.cacheId,
      privateTopic: { ...(await capture(key)), owned: await capture(ownedKey(key, scope)) },
    };
  });
  return [observation];
}

async function forgetTopicEntry(
  state: TopicNameStoreState,
  key: string,
  endpoint: string,
  snapshot?: TopicRevisions,
) {
  // Forum names and creators can share storage with another Bot API.
  // A private cleanup must also match the exact pre-delete observation.
  const matches = (row: CachedTopic, inMemory: boolean) => {
    if (row.retiredOn?.includes(endpoint)) {
      return false;
    }
    if (!snapshot) {
      return row.topicEndpoint === endpoint;
    }
    if (
      row.topicEndpoint !== endpoint &&
      (row.topicEndpoint !== undefined || row.botUserId !== undefined)
    ) {
      return false;
    }
    const revision = contentRevision(row);
    return revision === snapshot.stored || (inMemory && revision === snapshot.memory);
  };
  // Retire pre-upgrade private labels without erasing the original value
  // or allowing a replacement bot to inherit it after a restart.
  const retire = (row: CachedTopic) => snapshot && row.botUserId === undefined;
  if (!snapshot || snapshot.stored !== null) {
    const current = await state.persistentStore.observe(key);
    const row = storedTopic(current.value);
    if (row && matches(row, false)) {
      const result = await state.persistentStore.compareAndApply(
        key,
        current.comparison,
        retire(row)
          ? { operation: "update", action: "set", value: retireForEndpoint(row, endpoint) }
          : { operation: "delete", action: "delete" },
      );
      if (result.status === "conflict") {
        throw new Error("Telegram topic metadata changed during cleanup.");
      }
    }
  }
  const cached = state.store.get(key);
  if (cached && matches(cached, true)) {
    if (retire(cached)) {
      state.store.set(key, retireForEndpoint(cached, endpoint));
    } else {
      state.store.delete(key);
    }
  }
}

export async function forgetTelegramTopic(
  chatId: string,
  threadId: number,
  observations: readonly TelegramTopicCacheObservation[],
  endpoint: string,
  botUserId?: number,
) {
  const key = cacheKey(chatId, threadId);
  const owned = ownedKey(key, { topicEndpoint: endpoint, botUserId });
  for (const saved of observations) {
    await writeTopicStore(saved, async (state) => {
      const snapshot = saved.privateTopic;
      if (!snapshot) {
        if (!chatId.startsWith("-")) {
          throw new Error("Missing private Telegram topic ownership.");
        }
        await forgetTopicEntry(state, owned, endpoint);
        return;
      }
      // Retire the older name first so deleting a newer override cannot expose it.
      await forgetTopicEntry(state, key, endpoint, snapshot);
      if (snapshot.owned) {
        await forgetTopicEntry(state, owned, endpoint, snapshot.owned);
      }
    });
  }
}

export async function getTopicMetadata(
  chatId: number | string,
  threadId: number | string,
  scope?: TelegramTopicCacheScope,
  observation?: "observe",
): Promise<Readonly<TopicEntry> | undefined> {
  const key = cacheKey(chatId, threadId);
  const owner = telegramForumCreatorScope(chatId, scope);
  const read = async (
    keyScope: TelegramTopicCacheScope | undefined,
    kind: "creator" | "observe" | "known",
  ) => {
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
    const readEntry = () => state.store.get(knownKey(state.store, key, keyScope));
    const cached = topicForBot(readEntry(), keyScope);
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
      const entry = readEntry();
      if (typeof keyScope === "object" && !String(chatId).startsWith("-") && unattributed(entry)) {
        return undefined;
      }
      return topicForBot(entry, keyScope);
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
  creation: Omit<TopicDetails, "closed"> & {
    name: string;
  },
  scope: TelegramTopicCacheScope | undefined,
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
