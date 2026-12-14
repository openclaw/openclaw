import {
  asDateTimestampMs,
  isFutureDateTimestampMs,
  resolveDateTimestampMs,
  resolveExpiresAtMsFromDurationMs,
} from "openclaw/plugin-sdk/number-runtime";
import { createPluginStateErrorReporter } from "openclaw/plugin-sdk/plugin-state-runtime";
import { uniqueStrings } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  discordComponentRegistryState,
  getDiscordComponentRegistryPersistenceState,
  type DiscordRegistryPersistenceState,
  type DiscordRegistryStore,
  type PersistedDiscordRegistryEntry,
} from "./components-registry-state.js";
import type { DiscordComponentEntry, DiscordModalEntry } from "./components.js";
import { getOptionalDiscordRuntime } from "./runtime.js";

const DEFAULT_COMPONENT_TTL_MS = 30 * 60 * 1000;
const PERSISTENT_COMPONENT_NAMESPACE = "discord.components";
const PERSISTENT_MODAL_NAMESPACE = "discord.modals";
const PERSISTENT_REGISTRY_MAX_ENTRIES = 500;

function formatRegistryError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) {
    return { error: formatRegistryErrorValue(error) };
  }
  const details: Record<string, unknown> = {};
  const appendError = (prefix: "error" | "errorCause", entry: Error) => {
    details[prefix] = String(entry);
    details[`${prefix}Name`] = entry.name;
    details[`${prefix}Message`] = entry.message;
    if (entry.stack) {
      details[`${prefix}Stack`] = entry.stack;
    }
  };
  appendError("error", error);
  const cause = error.cause;
  if (cause instanceof Error) {
    appendError("errorCause", cause);
  } else if (cause !== undefined) {
    details.errorCause = formatRegistryErrorValue(cause);
  }
  return details;
}

const reportPersistentComponentRegistryError = createPluginStateErrorReporter(
  getOptionalDiscordRuntime,
  "discord",
  "component-registry-state",
  "Discord persistent component registry state failed",
  formatRegistryError,
);

function formatRegistryErrorValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint" ||
    typeof value === "symbol"
  ) {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? Object.prototype.toString.call(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function disablePersistentComponentRegistry(
  state: DiscordRegistryPersistenceState,
  error: unknown,
): void {
  state.persistentRegistryDisabled = true;
  state.persistentComponentStore = undefined;
  state.persistentModalStore = undefined;
  reportPersistentComponentRegistryError(error);
}

function openPersistentRegistryStore<T extends { id: string }>(
  state: DiscordRegistryPersistenceState,
  cached: DiscordRegistryStore<T> | undefined,
  namespace: string,
): DiscordRegistryStore<T> | undefined {
  if (state.persistentRegistryDisabled) {
    return undefined;
  }
  if (cached) {
    return cached;
  }
  const runtime = getOptionalDiscordRuntime();
  if (!runtime) {
    return undefined;
  }
  try {
    return runtime.state.openKeyedStore<PersistedDiscordRegistryEntry<T>>({
      namespace,
      maxEntries: PERSISTENT_REGISTRY_MAX_ENTRIES,
      defaultTtlMs: DEFAULT_COMPONENT_TTL_MS,
    });
  } catch (error) {
    disablePersistentComponentRegistry(state, error);
    return undefined;
  }
}

function getPersistentComponentStore(
  state: DiscordRegistryPersistenceState,
): DiscordRegistryStore<DiscordComponentEntry> | undefined {
  return (state.persistentComponentStore = openPersistentRegistryStore(
    state,
    state.persistentComponentStore,
    PERSISTENT_COMPONENT_NAMESPACE,
  ));
}

function getPersistentModalStore(
  state: DiscordRegistryPersistenceState,
): DiscordRegistryStore<DiscordModalEntry> | undefined {
  return (state.persistentModalStore = openPersistentRegistryStore(
    state,
    state.persistentModalStore,
    PERSISTENT_MODAL_NAMESPACE,
  ));
}

function pruneUndefinedRegistryValues<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.filter((entry) => entry !== undefined).map(pruneUndefinedRegistryValues) as T;
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) {
      continue;
    }
    result[key] = pruneUndefinedRegistryValues(entry);
  }
  return result as T;
}

function normalizeRegistryEntries<
  T extends { id: string; messageId?: string; createdAt?: number; expiresAt?: number },
>(entries: T[], params: { now: number; ttlMs: number; messageId?: string }): T[] {
  return entries.map((entry) => {
    const createdAt = resolveDateTimestampMs(entry.createdAt, params.now);
    const expiresAt =
      asDateTimestampMs(entry.expiresAt) ??
      resolveExpiresAtMsFromDurationMs(params.ttlMs, { nowMs: createdAt }) ??
      0;
    return { ...entry, messageId: params.messageId ?? entry.messageId, createdAt, expiresAt };
  });
}

function resolveEntry<T extends { expiresAt?: number }>(
  store: Map<string, T>,
  id: string,
): T | null {
  const entry = store.get(id);
  if (!entry) {
    return null;
  }
  const now = Date.now();
  if (entry.expiresAt !== undefined && !isFutureDateTimestampMs(entry.expiresAt, { nowMs: now })) {
    store.delete(id);
    return null;
  }
  return entry;
}

function readPersistedRegistryEntry<T extends { id: string }>(
  persisted: PersistedDiscordRegistryEntry<T> | undefined,
): T | null {
  if (persisted?.version !== 1 || typeof persisted.entry?.id !== "string") {
    return null;
  }
  return persisted.entry;
}

async function registerPersistentRegistryEntries<T extends { id: string }>(params: {
  entries: T[];
  entriesById: Map<string, T>;
  ttlMs: number;
  openStore: (state: DiscordRegistryPersistenceState) => DiscordRegistryStore<T> | undefined;
}): Promise<void> {
  if (params.entries.length === 0) {
    return;
  }
  const state = getDiscordComponentRegistryPersistenceState();
  const store = params.openStore(state);
  if (!store) {
    return;
  }
  await Promise.all(
    params.entries.map(async (entry) => {
      try {
        const persistedEntry = pruneUndefinedRegistryValues(entry);
        discordComponentRegistryState.memoryOnlyEntries.delete(entry);
        await store.register(
          entry.id,
          { version: 1, entry: persistedEntry },
          { ttlMs: params.ttlMs },
        );
      } catch (error) {
        const persisted = await store.lookup(entry.id).catch(() => null);
        if (persisted === undefined) {
          discordComponentRegistryState.memoryOnlyEntries.add(entry);
        } else {
          const durableEntry = readPersistedRegistryEntry(persisted ?? undefined);
          if (durableEntry) {
            params.entriesById.set(entry.id, durableEntry);
          } else {
            params.entriesById.delete(entry.id);
          }
        }
        disablePersistentComponentRegistry(state, error);
      }
    }),
  );
}

async function deletePersistentEntry<T extends { id: string }>(params: {
  id: string;
  openStore: (state: DiscordRegistryPersistenceState) => DiscordRegistryStore<T> | undefined;
}): Promise<boolean> {
  const state = getDiscordComponentRegistryPersistenceState();
  state.persistentRegistryDisabled = false;
  const store = params.openStore(state);
  if (!store) {
    return false;
  }
  try {
    await store.delete(params.id);
    return true;
  } catch (error) {
    disablePersistentComponentRegistry(state, error);
    return false;
  }
}

function resolveComponentConsumptionIds(entry: DiscordComponentEntry): string[] {
  if (!entry.consumptionGroupId) {
    return [entry.id];
  }
  const ids = entry.consumptionGroupEntryIds?.filter((id) => typeof id === "string" && id) ?? [];
  return ids.length > 0 ? uniqueStrings(ids) : [entry.id];
}

async function resolvePersistentRegistryEntry<T extends { id: string }>(params: {
  id: string;
  consume?: boolean;
  fallback?: T;
  openStore: (state: DiscordRegistryPersistenceState) => DiscordRegistryStore<T> | undefined;
}): Promise<T | null> {
  const state = getDiscordComponentRegistryPersistenceState();
  state.persistentRegistryDisabled = false;
  const store = params.openStore(state);
  if (!store) {
    return null;
  }
  try {
    const value =
      params.consume === false ? await store.lookup(params.id) : await store.consume(params.id);
    return value === undefined ? (params.fallback ?? null) : readPersistedRegistryEntry(value);
  } catch (error) {
    disablePersistentComponentRegistry(state, error);
    return null;
  }
}

export function registerDiscordComponentEntries(params: {
  entries: DiscordComponentEntry[];
  modals: DiscordModalEntry[];
  ttlMs?: number;
  messageId?: string;
}): Promise<void> {
  const now = Date.now();
  const ttlMs = params.ttlMs ?? DEFAULT_COMPONENT_TTL_MS;
  const entryOptions = { now, ttlMs, messageId: params.messageId };
  const normalizedEntries = normalizeRegistryEntries(params.entries, entryOptions);
  const normalizedModals = normalizeRegistryEntries(params.modals, entryOptions);
  return discordComponentRegistryState.withRegistryLock(async () => {
    for (const entry of normalizedEntries) {
      const store = discordComponentRegistryState.componentEntries;
      const previous = store.get(entry.id);
      if (!previous || discordComponentRegistryState.memoryOnlyEntries.has(previous)) {
        discordComponentRegistryState.memoryOnlyEntries.add(entry);
      }
      store.set(entry.id, entry);
    }
    for (const entry of normalizedModals) {
      const store = discordComponentRegistryState.modalEntries;
      const previous = store.get(entry.id);
      if (!previous || discordComponentRegistryState.memoryOnlyEntries.has(previous)) {
        discordComponentRegistryState.memoryOnlyEntries.add(entry);
      }
      store.set(entry.id, entry);
    }
    const pruneAt = Date.now();
    for (const store of [
      discordComponentRegistryState.componentEntries,
      discordComponentRegistryState.modalEntries,
    ]) {
      for (const [id, entry] of store) {
        if (
          entry.expiresAt !== undefined &&
          !isFutureDateTimestampMs(entry.expiresAt, { nowMs: pruneAt })
        ) {
          store.delete(id);
        }
      }
    }
    await Promise.all([
      registerPersistentRegistryEntries({
        entries: normalizedEntries,
        entriesById: discordComponentRegistryState.componentEntries,
        ttlMs,
        openStore: getPersistentComponentStore,
      }),
      registerPersistentRegistryEntries({
        entries: normalizedModals,
        entriesById: discordComponentRegistryState.modalEntries,
        ttlMs,
        openStore: getPersistentModalStore,
      }),
    ]);
  });
}

async function resolveRegistryEntry<T extends { id: string; expiresAt?: number }>(params: {
  id: string;
  consume?: boolean;
  entries: Map<string, T>;
  openStore: (state: DiscordRegistryPersistenceState) => DiscordRegistryStore<T> | undefined;
}): Promise<T | null> {
  const inMemory = resolveEntry(params.entries, params.id);
  if (
    inMemory &&
    (params.consume === false || discordComponentRegistryState.memoryOnlyEntries.has(inMemory))
  ) {
    return inMemory;
  }
  return resolvePersistentRegistryEntry({ ...params, fallback: inMemory ?? undefined });
}

export async function resolveDiscordComponentEntryWithPersistence(params: {
  id: string;
  consume?: boolean;
}): Promise<DiscordComponentEntry | null> {
  return discordComponentRegistryState.withRegistryLock(async () => {
    const entries = discordComponentRegistryState.componentEntries;
    const entry = await resolveRegistryEntry({
      ...params,
      entries,
      openStore: getPersistentComponentStore,
    });
    if (!entry || params.consume === false) {
      return entry;
    }
    const ids = resolveComponentConsumptionIds(entry);
    const durableIds = ids.filter((id) => {
      const sibling = entries.get(id);
      return (
        id !== params.id &&
        (!sibling || !discordComponentRegistryState.memoryOnlyEntries.has(sibling))
      );
    });
    const settled = await Promise.all(
      durableIds.map((id) => deletePersistentEntry({ id, openStore: getPersistentComponentStore })),
    );
    if (!settled.every(Boolean)) {
      if (!entries.has(params.id)) {
        entries.set(params.id, entry);
      }
      return null;
    }
    entries.delete(params.id);
    for (const id of ids) {
      entries.delete(id);
    }
    return entry;
  });
}

export async function resolveDiscordModalEntryWithPersistence(params: {
  id: string;
  consume?: boolean;
}): Promise<DiscordModalEntry | null> {
  return discordComponentRegistryState.withRegistryLock(async () => {
    const entries = discordComponentRegistryState.modalEntries;
    const entry = await resolveRegistryEntry({
      ...params,
      entries,
      openStore: getPersistentModalStore,
    });
    if (entry && params.consume !== false) {
      entries.delete(params.id);
    }
    return entry;
  });
}
