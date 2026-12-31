import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ISyncData, IRooms, IStoredClientOpts } from "matrix-js-sdk/lib/matrix.js";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { sha256Hex as digestText } from "openclaw/plugin-sdk/node-crypto-runtime";
import { asSafeIntegerInRange } from "openclaw/plugin-sdk/number-runtime";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { chunkMatrixStateJson, readMatrixStateChunks } from "../chunked-state.js";
import { resolveMatrixSqliteStateEnv } from "../sqlite-state.js";

export const MATRIX_SYNC_CACHE_VERSION = 1;
const SYNC_CACHE_NAMESPACE = "sync-cache";
const SYNC_CACHE_MAX_ENTRIES = 20_000;
const SYNC_CACHE_MAX_CHUNKS = Math.floor((SYNC_CACHE_MAX_ENTRIES - 1) / 2);
const SYNC_CACHE_META_KEY = "current:meta";
const SYNC_CACHE_CHUNK_PREFIX = "current:sync:";
const SYNC_CACHE_CHUNK_BYTES = 24_000;

const syncCacheOperations = new KeyedAsyncQueue();

export type PersistedMatrixSyncStore = {
  version: number;
  savedSync: ISyncData | null;
  clientOptions?: IStoredClientOpts;
  cleanShutdown?: boolean;
};

type MatrixSyncCacheMeta = {
  kind: "meta";
  version: number;
  generation: string;
  chunkCount: number;
  syncDigest?: string;
  clientOptions?: IStoredClientOpts;
  cleanShutdown?: boolean;
};

type MatrixSyncCacheChunk = {
  kind: "sync-chunk";
  index: number;
  data: string;
};

export type MatrixSyncCacheRecord = MatrixSyncCacheMeta | MatrixSyncCacheChunk;

type MatrixSyncCacheAsyncStore = Pick<
  PluginStateKeyedStore<MatrixSyncCacheRecord>,
  "delete" | "entries" | "lookup" | "lookupMany" | "register"
>;

function normalizeRoomsData(value: unknown): IRooms | null {
  if (!isRecord(value)) {
    return null;
  }
  const join = isRecord(value.join) ? value.join : {};
  // SDK 44 stores final state under the MSC key. Without it, replaying the
  // timeline in SDK 45 can overwrite a later correction to the same state key.
  const previousKey = "org.matrix.msc4222.state_after";
  for (const room of Object.values(join)) {
    if (!isRecord(room) || !(previousKey in room)) {
      continue;
    }
    const previous = room[previousKey];
    if (isRecord(previous) && Array.isArray(previous.events)) {
      room.state_after ??= previous;
    }
    delete room[previousKey];
  }
  return {
    // SAFETY: Other joined-room fields remain opaque SDK snapshot data after the record check.
    join: join as IRooms["join"],
    // SAFETY: Invited-room fields remain opaque SDK snapshot data after the record check.
    invite: isRecord(value.invite) ? (value.invite as IRooms["invite"]) : {},
    // SAFETY: Left-room fields remain opaque SDK snapshot data after the record check.
    leave: isRecord(value.leave) ? (value.leave as IRooms["leave"]) : {},
    // SAFETY: Knocked-room fields remain opaque SDK snapshot data after the record check.
    knock: isRecord(value.knock) ? (value.knock as IRooms["knock"]) : {},
  };
}

function toPersistedSyncData(value: unknown): ISyncData | null {
  if (!isRecord(value)) {
    return null;
  }
  if (typeof value.nextBatch === "string" && value.nextBatch.trim()) {
    const roomsData = normalizeRoomsData(value.roomsData);
    if (!Array.isArray(value.accountData) || !roomsData) {
      return null;
    }
    return {
      nextBatch: value.nextBatch,
      accountData: value.accountData,
      roomsData,
    };
  }

  return null;
}

function normalizePersistedStore(value: unknown): PersistedMatrixSyncStore | null {
  if (!isRecord(value) || value.version !== MATRIX_SYNC_CACHE_VERSION) {
    return null;
  }
  return {
    version: MATRIX_SYNC_CACHE_VERSION,
    savedSync: toPersistedSyncData(value.savedSync),
    clientOptions: isRecord(value.clientOptions)
      ? (value.clientOptions as IStoredClientOpts) // SAFETY: SDK options remain opaque after record validation.
      : undefined,
    cleanShutdown: value.cleanShutdown === true,
  };
}

function normalizeLegacyPersistedStore(value: unknown): PersistedMatrixSyncStore | null {
  const persisted = normalizePersistedStore(value);
  if (persisted) {
    return persisted;
  }
  return {
    version: MATRIX_SYNC_CACHE_VERSION,
    savedSync: toPersistedSyncData(value),
    cleanShutdown: false,
  };
}

export async function readPersistedStoreFromStore(params: {
  storageRootDir: string;
  store: Pick<PluginStateKeyedStore<MatrixSyncCacheRecord>, "lookup" | "lookupMany">;
}): Promise<PersistedMatrixSyncStore | null> {
  const { storageRootDir, store } = params;
  return syncCacheOperations.enqueue(path.resolve(storageRootDir), () => readPersistedStore(store));
}

async function readPersistedStore(
  store: Pick<PluginStateKeyedStore<MatrixSyncCacheRecord>, "lookup" | "lookupMany">,
): Promise<PersistedMatrixSyncStore | null> {
  const meta = await store.lookup(SYNC_CACHE_META_KEY);
  if (!isSyncCacheMeta(meta)) {
    return null;
  }
  const chunks = await readMatrixStateChunks(
    store,
    Array.from({ length: meta.chunkCount }, (_, index) => chunkKey(meta.generation, index)),
    "sync-chunk",
  );
  const syncJson = chunks?.join("") ?? "";
  const intact =
    chunks !== null && (chunks.length === 0 || meta.syncDigest === digestText(syncJson));
  let savedSync: unknown = null;
  if (intact && chunks.length > 0) {
    try {
      savedSync = JSON.parse(syncJson);
    } catch {
      savedSync = null;
    }
  }
  return normalizePersistedStore({
    version: MATRIX_SYNC_CACHE_VERSION,
    savedSync,
    clientOptions: meta.clientOptions,
    cleanShutdown: intact && meta.cleanShutdown,
  });
}

function chunkKey(generation: string, index: number): string {
  return `${SYNC_CACHE_CHUNK_PREFIX}${generation}:${index}`;
}

function resolveLegacySyncCachePath(storageRootDir: string): string {
  return path.join(storageRootDir, "bot-storage.json");
}

function isSyncCacheMeta(value: unknown): value is MatrixSyncCacheMeta {
  return (
    isRecord(value) &&
    value.kind === "meta" &&
    value.version === MATRIX_SYNC_CACHE_VERSION &&
    typeof value.generation === "string" &&
    value.generation.trim() !== "" &&
    asSafeIntegerInRange(value.chunkCount, { min: 0, max: SYNC_CACHE_MAX_CHUNKS }) !== undefined
  );
}

export async function readLegacyMatrixSyncCacheState(
  storageRootDir: string,
): Promise<PersistedMatrixSyncStore | null> {
  const { decodeUtf8Input, Utf8InputError } =
    await import("openclaw/plugin-sdk/runtime-doctor-migrations");
  try {
    const raw = decodeUtf8Input(
      await fs.readFile(resolveLegacySyncCachePath(storageRootDir)),
      "Legacy Matrix sync cache",
    );
    const persisted = normalizeLegacyPersistedStore(JSON.parse(raw));
    if (!persisted?.savedSync && !persisted?.clientOptions) {
      return null;
    }
    return persisted;
  } catch (error) {
    if (error instanceof Utf8InputError) {
      throw error;
    }
    return null;
  }
}

export async function hasMatrixSyncCacheStateInStore(params: {
  storageRootDir: string;
  store: Pick<PluginStateKeyedStore<MatrixSyncCacheRecord>, "lookup" | "lookupMany">;
}): Promise<boolean> {
  return Boolean((await readPersistedStoreFromStore(params))?.savedSync);
}

export async function writeMatrixSyncCacheStateToStore(params: {
  storageRootDir: string;
  payload: PersistedMatrixSyncStore;
  store: MatrixSyncCacheAsyncStore;
}): Promise<void> {
  const { storageRootDir, store, payload } = params;
  const syncJson = payload.savedSync ? JSON.stringify(payload.savedSync) : "";
  const syncDigest = syncJson ? digestText(syncJson) : undefined;
  const cleanShutdown = payload.cleanShutdown === true;
  const clientOptions = payload.clientOptions;
  const metadata: Omit<MatrixSyncCacheMeta, "generation" | "chunkCount"> = {
    kind: "meta",
    version: MATRIX_SYNC_CACHE_VERSION,
    ...(syncDigest ? { syncDigest } : {}),
    cleanShutdown,
    ...(clientOptions ? { clientOptions } : {}),
  };
  return syncCacheOperations.enqueue(path.resolve(storageRootDir), async () => {
    const entries = await store.entries();
    const current = entries.find(({ key }) => key === SYNC_CACHE_META_KEY)?.value;
    let retainedKeys: Set<string> | undefined;
    if (isSyncCacheMeta(current) && current.syncDigest === syncDigest) {
      const keys = Array.from({ length: current.chunkCount }, (_, index) =>
        chunkKey(current.generation, index),
      );
      const rows = new Map(entries.map(({ key, value }) => [key, value]));
      const chunks = await readMatrixStateChunks(
        { lookup: async (key) => rows.get(key) },
        keys,
        "sync-chunk",
      );
      if (chunks?.join("") === syncJson) {
        retainedKeys = new Set(keys);
        if (
          (current.cleanShutdown === true) !== cleanShutdown ||
          !isDeepStrictEqual(current.clientOptions, clientOptions)
        ) {
          await store.register(SYNC_CACHE_META_KEY, {
            ...metadata,
            generation: current.generation,
            chunkCount: current.chunkCount,
          });
        }
      }
    }
    if (!retainedKeys) {
      const generation = randomUUID().replaceAll("-", "");
      const chunks = chunkMatrixStateJson(
        syncJson,
        SYNC_CACHE_CHUNK_BYTES,
        SYNC_CACHE_MAX_CHUNKS,
        "Matrix sync cache exceeds SQLite chunk limit",
      );
      for (const [index, data] of chunks.entries()) {
        await store.register(chunkKey(generation, index), { kind: "sync-chunk", index, data });
      }
      await store.register(SYNC_CACHE_META_KEY, {
        ...metadata,
        generation,
        chunkCount: chunks.length,
      });
    }
    for (const { key } of entries) {
      if (key.startsWith(SYNC_CACHE_CHUNK_PREFIX) && !retainedKeys?.has(key)) {
        await store.delete(key);
      }
    }
  });
}

export function openMatrixSyncCacheStoreOptions(storageRootDir: string) {
  return {
    namespace: SYNC_CACHE_NAMESPACE,
    maxEntries: SYNC_CACHE_MAX_ENTRIES,
    env: resolveMatrixSqliteStateEnv({ stateDir: storageRootDir }),
  };
}

export async function deleteMatrixSyncCacheStateFromStore(params: {
  storageRootDir: string;
  store: MatrixSyncCacheAsyncStore;
}): Promise<void> {
  const { storageRootDir, store } = params;
  return syncCacheOperations.enqueue(path.resolve(storageRootDir), async () => {
    await store.delete(SYNC_CACHE_META_KEY);
    for (const row of await store.entries()) {
      if (row.key.startsWith(SYNC_CACHE_CHUNK_PREFIX)) {
        await store.delete(row.key);
      }
    }
    await fs.rm(resolveLegacySyncCachePath(storageRootDir), { force: true }).catch(() => undefined);
  });
}
