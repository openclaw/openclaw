import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runtimeAuthProfileRowsCache } from "./runtime-persisted-rows.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  getRuntimeAuthProfileStoreSnapshotAtDatabasePath,
  registerRuntimeAuthProfileExternalRefresh,
  retireRuntimeAuthProfileStoreFacts,
  setRuntimeAuthProfileStoreSnapshotAtDatabasePath,
} from "./runtime-snapshots.js";
import type { AuthProfileStore } from "./types.js";

const observation = vi.hoisted<{
  onChange?: (change: {
    directory: string;
    identityChanged: boolean;
    sourcesChanged: boolean;
    createdPaths: readonly string[];
  }) => void | Promise<void>;
}>(() => ({}));

// mock-isolation: Supply file events without native watches to prove snapshot retirement and refresh settlement.
vi.mock("./file-state.js", () => ({
  noteAuthProfileFileWrite() {},
  refreshAuthProfileFileState: async () => {},
  authProfileSourceExists: () => false,
  readAuthProfileDatabaseIdentity: vi.fn(),
  captureAuthProfileFileIdentityAsync: vi.fn(),
  authProfileFileChanges: observation,
}));

const sharedDatabase = "/tmp/auth-file-invalidation/shared/openclaw-agent.sqlite";
const agentDatabase = "/tmp/auth-file-invalidation/agent/openclaw-agent.sqlite";
const unrelatedDatabase = "/tmp/auth-file-invalidation/unrelated/openclaw-agent.sqlite";

function publishSnapshot(databasePath: string, key: string): void {
  const store: AuthProfileStore = {
    version: 1,
    profiles: { example: { type: "api_key", provider: "example", key } },
  };
  setRuntimeAuthProfileStoreSnapshotAtDatabasePath(
    store,
    databasePath,
    path.dirname(databasePath),
    { databasePath, sharedDatabasePath: sharedDatabase, location: "legacy-main" },
  );
}

function publishAgent(key: string): void {
  publishSnapshot(agentDatabase, key);
}

function observeSharedReplacement(): void {
  void observation.onChange?.({
    directory: path.dirname(sharedDatabase),
    identityChanged: true,
    sourcesChanged: false,
    createdPaths: [],
  });
}

beforeEach(() => clearRuntimeAuthProfileStoreSnapshots());
afterEach(() => clearRuntimeAuthProfileStoreSnapshots());

it("retires only the requested snapshot when external refresh declines", async () => {
  registerRuntimeAuthProfileExternalRefresh(async () => false);
  publishAgent("target");
  publishSnapshot(unrelatedDatabase, "unrelated");

  await retireRuntimeAuthProfileStoreFacts(path.dirname(agentDatabase));

  expect(getRuntimeAuthProfileStoreSnapshotAtDatabasePath(agentDatabase)).toBeUndefined();
  expect(getRuntimeAuthProfileStoreSnapshotAtDatabasePath(unrelatedDatabase)).toMatchObject({
    profiles: { example: { key: "unrelated" } },
  });
});

it("retains snapshots when the active external refresh accepts the affected owner", async () => {
  registerRuntimeAuthProfileExternalRefresh(async (paths) => {
    expect(paths).toEqual([agentDatabase]);
    return true;
  });
  publishAgent("target");
  publishSnapshot(unrelatedDatabase, "unrelated");

  await retireRuntimeAuthProfileStoreFacts(path.dirname(agentDatabase));

  expect(getRuntimeAuthProfileStoreSnapshotAtDatabasePath(agentDatabase)).toMatchObject({
    profiles: { example: { key: "target" } },
  });
  expect(getRuntimeAuthProfileStoreSnapshotAtDatabasePath(unrelatedDatabase)).toMatchObject({
    profiles: { example: { key: "unrelated" } },
  });
});

it("retires an inherited snapshot when its shared database changes without a shared snapshot", async () => {
  const refreshed = Promise.withResolvers<boolean>();
  registerRuntimeAuthProfileExternalRefresh(() => refreshed.promise);
  publishAgent("inherited");
  expect(getRuntimeAuthProfileStoreSnapshotAtDatabasePath(sharedDatabase)).toBeUndefined();
  expect(getRuntimeAuthProfileStoreSnapshotAtDatabasePath(agentDatabase)).toBeDefined();

  observeSharedReplacement();

  expect(getRuntimeAuthProfileStoreSnapshotAtDatabasePath(agentDatabase)).toBeUndefined();
  refreshed.resolve(true);
  await refreshed.promise;
});

it.each([
  { outcome: "declined", reset: true },
  { outcome: "failed", reset: true },
  { outcome: "declined", reset: false },
  { outcome: "failed", reset: false },
] as const)(
  "keeps newer snapshots when external refresh $outcome (reset: $reset)",
  async ({ outcome, reset }) => {
    const started = Promise.withResolvers<void>();
    const refreshed = Promise.withResolvers<boolean>();
    registerRuntimeAuthProfileExternalRefresh(() => {
      started.resolve();
      return refreshed.promise;
    });
    publishAgent("before");
    observeSharedReplacement();
    await started.promise;

    if (reset) {
      clearRuntimeAuthProfileStoreSnapshots();
    }
    publishAgent("replacement");
    if (outcome === "declined") {
      refreshed.resolve(false);
    } else {
      refreshed.reject(new Error("Previous lifecycle refresh failed"));
    }
    await refreshed.promise.catch(() => undefined);

    expect(
      getRuntimeAuthProfileStoreSnapshotAtDatabasePath(agentDatabase)?.profiles.example,
    ).toEqual({
      type: "api_key",
      provider: "example",
      key: "replacement",
    });
  },
);

it.each([false, true])(
  "retains first-file snapshots only with known source provenance: %s",
  async (knownSource) => {
    registerRuntimeAuthProfileExternalRefresh(async () => true);
    publishAgent("inherited");
    if (knownSource) {
      runtimeAuthProfileRowsCache.recordSource(sharedDatabase, "absent", null);
    }
    await observation.onChange?.({
      directory: path.dirname(sharedDatabase),
      identityChanged: false,
      sourcesChanged: false,
      createdPaths: [sharedDatabase],
    });
    expect(getRuntimeAuthProfileStoreSnapshotAtDatabasePath(agentDatabase) !== undefined).toBe(
      knownSource,
    );
  },
);
