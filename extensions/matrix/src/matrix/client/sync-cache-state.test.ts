import { createPluginStateSyncKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { expect, it, vi } from "vitest";
import {
  MATRIX_SYNC_CACHE_VERSION,
  openMatrixSyncCacheStoreOptions,
  readPersistedStoreFromStore,
  writeMatrixSyncCacheStateToStore,
  type MatrixSyncCacheRecord,
  type PersistedMatrixSyncStore,
} from "./sync-cache-state.js";
import { useSyncStoreFixture } from "./sync-store.test-support.js";

const fixture = useSyncStoreFixture("matrix-sync-cache-state-");

it("keeps a committed snapshot across equal flushes and publishes only changed shutdown metadata", async () => {
  const options = openMatrixSyncCacheStoreOptions(fixture.root);
  const openStore = () => {
    const sqlite = createPluginStateSyncKeyedStoreForTests<MatrixSyncCacheRecord>(
      "matrix",
      options,
    );
    return {
      lookup: async (key: string) => sqlite.lookup(key),
      entries: async () => sqlite.entries(),
      register: async (key: string, value: MatrixSyncCacheRecord) => sqlite.register(key, value),
      delete: async (key: string) => sqlite.delete(key),
    };
  };
  const sqlite = openStore();
  const store = {
    ...sqlite,
    register: vi.fn(sqlite.register),
    delete: vi.fn(sqlite.delete),
  };
  const savedSync: NonNullable<PersistedMatrixSyncStore["savedSync"]> = {
    nextBatch: "committed-token",
    roomsData: { join: {}, invite: {}, leave: {}, knock: {} },
    accountData: [{ type: "m.synthetic", content: { body: "cache fixture ".repeat(5_000) } }],
  };
  const flush = async (cleanShutdown: boolean) =>
    await writeMatrixSyncCacheStateToStore({
      storageRootDir: fixture.root,
      store,
      payload: { version: MATRIX_SYNC_CACHE_VERSION, savedSync, cleanShutdown },
    });
  await flush(false);
  store.register.mockClear();
  store.delete.mockClear();

  await flush(false);
  await flush(false);
  await flush(true);

  expect(store.register.mock.calls.map(([key]) => key)).toEqual(["current:meta"]);
  expect(store.delete).not.toHaveBeenCalled();
  await closeOpenClawStateDatabaseAsync();
  const read = () =>
    readPersistedStoreFromStore({
      storageRootDir: fixture.root,
      store: openStore(),
    });
  await expect(read()).resolves.toMatchObject({ savedSync, cleanShutdown: true });

  const missing = (await sqlite.entries()).find(({ value }) => value.kind === "sync-chunk");
  expect(missing).toBeDefined();
  await sqlite.delete(missing!.key);
  await flush(true);
  await expect(read()).resolves.toMatchObject({ savedSync, cleanShutdown: true });
});
