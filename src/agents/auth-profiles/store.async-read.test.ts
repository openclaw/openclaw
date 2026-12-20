import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import { SqliteSnapshotCleanupError } from "../../infra/sqlite-lifecycle-errors.js";
import * as sqliteWorker from "../../infra/sqlite-readonly-worker.js";
import { inspectDatabasePathIdentitySync } from "../../infra/sqlite-worker-identity.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  createAgentDatabaseInspectionRefusal,
  recordAgentDatabaseAdmissions,
} from "../../state/agent-database-admission.js";
import { withArtifactPreservingStateReads } from "../../state/artifact-preserving-state-reads.js";
import { revokeAgentDatabaseResources } from "../../state/openclaw-agent-db-resources.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { captureAuthProfileCredentialAuthority } from "../../state/user-model-account-authority.js";
import * as fileState from "./file-state.js";
import * as migration from "./legacy-source-diagnostic.js";
import { noteCommittedSharedAuthStoreOwnership } from "./path-resolve.js";
import { prepareSharedAuthStoreOwnershipForNative } from "./path-resolve.native.js";
import * as persistedStore from "./persisted.js";
import { runtimeAuthProfileRowsCache } from "./runtime-persisted-rows.js";
import { authProfileRuntimeMode } from "./runtime-scope.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  noteRuntimeAuthProfileStorePersistedMutation,
  setRuntimeAuthProfileStoreSnapshot,
} from "./runtime-snapshots.js";
import * as sqliteRead from "./sqlite-read.js";
import { AuthProfileStoreUnreadableError } from "./store-unreadable-error.js";
import { createAuthProfileStoreRuntime } from "./store.js";
import type { AuthProfileStore, AuthProfileRowRead } from "./types.js";

const reader = vi.hoisted(() => ({
  agentId: "main",
  identity: undefined,
  databaseIdentity: undefined,
  source: { kind: "shared-state" as const, databasePath: "/fixture/shared.sqlite" },
  signal: new AbortController().signal,
  captureCredentialAuthority: () => undefined,
  read: vi.fn(),
  track: <T>(operation: Promise<T>) => operation,
  assertCurrent: vi.fn(),
  dispose: vi.fn(async () => {}),
}));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
beforeEach(() => {
  reader.assertCurrent.mockReset();
  reader.read.mockReset();
  vi.spyOn(sqliteRead, "prepareAgentAuthProfileRowsRead").mockResolvedValue(reader);
});

function useAgentWorkerRows() {
  vi.mocked(sqliteRead.prepareAgentAuthProfileRowsRead).mockRestore();
  vi.spyOn(sqliteWorker, "runSqliteReadOnlyWorker").mockImplementation(reader.read);
}

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  migration.clearAuthProfileMigrationDiagnostics();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
});

function readableRows(
  store: AuthProfileStore = { version: 1, profiles: {} },
  state: AuthProfileRowRead["state"] = { status: "missing", reason: "row" },
): AuthProfileRowRead {
  return { store: { status: "readable", raw: store }, state, cacheable: true };
}

function createRuntime(overlayExternalAuthProfiles = (store: AuthProfileStore) => store) {
  return createAuthProfileStoreRuntime({
    listRuntimeExternalAuthProfiles: () => [],
    overlayExternalAuthProfiles,
    withPreparedExternalAuthProfiles: async (_params, run) => run(),
  });
}

function setup(label: string, overlay?: Parameters<typeof createRuntime>[0]) {
  const root = tempDirs.make(`openclaw-auth-${label}-`);
  const agentDir = path.join(root, "agents/worker/agent");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const runtime = createRuntime(overlay);
  const load = (
    options: Parameters<typeof runtime.loadAuthProfileStoreForRuntimeAsync>[1] = {},
    dir: string | null = agentDir,
  ) =>
    runtime.loadAuthProfileStoreForRuntimeAsync(dir ?? undefined, {
      inheritedAuthDir: dir ?? undefined,
      externalCli: { mode: "none" },
      ...options,
    });
  return { root, agentDir, env: { OPENCLAW_STATE_DIR: root }, runtime, load };
}

function customStore(id: string, key = "fixture", provider = "custom"): AuthProfileStore {
  return { version: 1, profiles: { [id]: { type: "api_key", provider, key } } };
}

function setupWorker(label: string, overlay?: Parameters<typeof createRuntime>[0]) {
  const fixture = setup(label, overlay);
  createCacheDatabase(fixture.agentDir);
  useAgentWorkerRows();
  return fixture;
}

function writeInspectionStore(agentDir: string, store: AuthProfileStore) {
  fs.mkdirSync(agentDir, { recursive: true });
  const databasePath = path.join(agentDir, "openclaw-agent.sqlite");
  using database = openNodeSqliteDatabase(databasePath);
  database.exec(
    "CREATE TABLE IF NOT EXISTS auth_profile_store (store_key TEXT PRIMARY KEY, store_json TEXT)",
  );
  database
    .prepare("INSERT OR REPLACE INTO auth_profile_store VALUES ('primary', ?)")
    .run(JSON.stringify(store));
  return databasePath;
}

it("reuses inherited rows without retaining their image or reader and reads fresh next scope", async () => {
  const { root, agentDir, env, load } = setup("inspection-reuse");
  vi.stubEnv("XDG_CACHE_HOME", root);
  vi.mocked(sqliteRead.prepareAgentAuthProfileRowsRead).mockRestore();
  using preparation = vi.spyOn(sqliteRead, "prepareAgentAuthProfileRowsRead");
  const inheritedDir = path.join(root, "agents/main/agent");
  const otherDir = path.join(root, "agents/other/agent");
  const inheritedPath = writeInspectionStore(inheritedDir, customStore("custom:shared", "first"));
  const alternateDir = path.join(root, "agents/alternate/agent");
  const alternatePath = writeInspectionStore(alternateDir, customStore("custom:alternate"));
  const locals = [
    writeInspectionStore(agentDir, customStore("custom:local", "worker")),
    writeInspectionStore(otherDir, customStore("custom:other", "other")),
  ];
  noteCommittedSharedAuthStoreOwnership({ location: "legacy-main" }, env);
  const captureSources = () =>
    [inheritedPath, alternatePath, ...locals].flatMap((file) =>
      ["", "-wal", "-shm", "-journal"].map((suffix) =>
        fs.existsSync(file + suffix) ? fs.readFileSync(file + suffix) : undefined,
      ),
    );
  using worker = vi.spyOn(sqliteWorker, "runSqliteReadOnlyWorker");
  using spawns = vi.spyOn(childProcess, "spawn");
  try {
    for (const value of ["first", "second"]) {
      if (value === "second") {
        writeInspectionStore(inheritedDir, customStore("custom:shared", value));
      }
      const originals = captureSources();
      worker.mockClear();
      await withArtifactPreservingStateReads(
        async () => {
          for (const directory of [inheritedDir, agentDir, otherDir]) {
            preparation.mockClear();
            const loaded = await load({ inheritedAuthDir: undefined }, directory);
            expect(loaded.profiles).toEqual({
              ...customStore("custom:shared", value).profiles,
              ...(directory === agentDir ? customStore("custom:local", "worker").profiles : {}),
              ...(directory === otherDir ? customStore("custom:other", "other").profiles : {}),
            });
            loaded.profiles["custom:shared"] = customStore(
              "custom:shared",
              "caller-overlay",
            ).profiles["custom:shared"]!;
            if (process.platform === "linux") {
              const deletedImages = spawns.mock.results.flatMap((result) => {
                const pid = result.type === "return" ? result.value.pid : undefined;
                if (pid === undefined) {
                  return [];
                }
                try {
                  return fs.readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
                    try {
                      const target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
                      return target.startsWith(`${root}${path.sep}openclaw${path.sep}`) &&
                        target.endsWith("/database.sqlite (deleted)")
                        ? [target]
                        : [];
                    } catch (error) {
                      if (hasErrnoCode(error, "ENOENT")) {
                        return [];
                      }
                      throw error;
                    }
                  });
                } catch (error) {
                  if (hasErrnoCode(error, "ENOENT")) {
                    return [];
                  }
                  throw error;
                }
              });
              expect(deletedImages).toEqual([]);
            }
            for (const result of preparation.mock.results) {
              await expect((await result.value).read()).rejects.toThrow("closed");
            }
          }
          const authCalls = worker.mock.calls.filter(([, options]) =>
            ["auth-profile-rows"].includes(options.mode),
          );
          expect(authCalls[0]).toEqual([
            inheritedPath,
            expect.objectContaining({ mode: "auth-profile-rows" }),
          ]);
          expect(authCalls).toHaveLength(4);
          expect((await load({ inheritedAuthDir: alternateDir }, agentDir)).profiles).toEqual({
            ...customStore("custom:alternate").profiles,
            ...customStore("custom:local", "worker").profiles,
          });
          expect((await load({ inheritedAuthDir: undefined }, agentDir)).profiles).toEqual({
            ...customStore("custom:shared", value).profiles,
            ...customStore("custom:local", "worker").profiles,
          });
          expect(
            worker.mock.calls.filter(
              ([pathname, options]) =>
                pathname === inheritedPath && ["auth-profile-rows"].includes(options.mode),
            ),
          ).toHaveLength(2);
          for (const file of [inheritedPath, alternatePath, ...locals]) {
            expect(runtimeAuthProfileRowsCache.hasSource(file)).toBe(false);
          }
        },
        { agentDatabases: true },
      );
      expect(captureSources()).toEqual(originals);
    }
  } finally {
    await Promise.all(revokeAgentDatabaseResources({ rootPath: root }));
  }
});

it("does not treat a canonical inherited cleanup failure as a recorded auth refusal", async () => {
  const { root, agentDir, env, load } = setup("inspection-cleanup");
  vi.stubEnv("XDG_CACHE_HOME", root);
  vi.mocked(sqliteRead.prepareAgentAuthProfileRowsRead).mockRestore();
  writeInspectionStore(agentDir, customStore("custom:local"));
  const inheritedDir = path.join(root, "agents/main/agent");
  const inheritedPath = writeInspectionStore(inheritedDir, customStore("custom:shared"));
  const original = fs.readFileSync(inheritedPath);
  recordAgentDatabaseAdmissions(
    [
      createAgentDatabaseInspectionRefusal({
        agentId: "main",
        paths: [inheritedPath],
        reason: "Synthetic refused source.",
      }),
    ],
    { env, source: "startup" },
  );
  const failure = new SqliteSnapshotCleanupError("synthetic worker cleanup failed");
  const read = sqliteWorker.runSqliteReadOnlyWorker;
  vi.spyOn(sqliteWorker, "runSqliteReadOnlyWorker").mockImplementation(async (...args) => {
    const value = await read(...args);
    if (args[0] === inheritedPath && ["auth-profile-rows"].includes(args[1].mode)) {
      throw failure;
    }
    return value;
  });
  try {
    await expect(
      withArtifactPreservingStateReads(() => load({ inheritedAuthDir: inheritedDir }), {
        agentDatabases: true,
      }),
    ).rejects.toBe(failure);
    expect(fs.readFileSync(inheritedPath)).toEqual(original);
    expect(runtimeAuthProfileRowsCache.hasSource(inheritedPath)).toBe(false);
  } finally {
    recordAgentDatabaseAdmissions([], { env, source: "startup" });
    await Promise.all(revokeAgentDatabaseResources({ rootPath: root }));
  }
});

it.each([false, true])(
  "handles an unreadable inherited inspection (matching refusal: %s)",
  async (matchingRefusal) => {
    const { root, agentDir, env, load } = setup("inspection-refusal");
    vi.stubEnv("XDG_CACHE_HOME", root);
    vi.mocked(sqliteRead.prepareAgentAuthProfileRowsRead).mockRestore();
    const local = customStore("custom:local");
    writeInspectionStore(agentDir, local);
    const inheritedDir = path.join(root, "agents/main/agent");
    fs.mkdirSync(inheritedDir, { recursive: true });
    const inheritedPath = path.join(inheritedDir, "openclaw-agent.sqlite");
    const original = "unreadable synthetic SQLite source";
    fs.writeFileSync(inheritedPath, original);
    recordAgentDatabaseAdmissions(
      matchingRefusal
        ? [
            createAgentDatabaseInspectionRefusal({
              agentId: "main",
              paths: [inheritedPath],
              reason: "Synthetic unreadable inherited source.",
            }),
          ]
        : [],
      { env, source: "startup" },
    );
    try {
      await withArtifactPreservingStateReads(
        async () => {
          const loading = load({ inheritedAuthDir: inheritedDir });
          if (matchingRefusal) {
            expect((await loading).profiles).toEqual(local.profiles);
          } else {
            await expect(loading).rejects.toBeInstanceOf(AuthProfileStoreUnreadableError);
          }
        },
        { agentDatabases: true },
      );
      expect(fs.readFileSync(inheritedPath, "utf8")).toBe(original);
    } finally {
      recordAgentDatabaseAdmissions([], { env, source: "startup" });
      await Promise.all(revokeAgentDatabaseResources({ rootPath: root }));
    }
  },
);

it.each(["agent", "shared"] as const)(
  "seeds selected %s credential authority from canonical rows instead of runtime overlays",
  async (source) => {
    const profileId = "custom:account";
    const { root, agentDir, env, load } = setup("authority-rows", (store) => {
      store.profiles[profileId] = { type: "api_key", provider: "custom", key: "runtime-overlay" };
      return store;
    });
    createCacheDatabase(agentDir);
    fs.mkdirSync(path.join(root, "state"));
    using sharedDatabase = openNodeSqliteDatabase(path.join(root, "state/openclaw.sqlite"));
    sharedDatabase.exec("CREATE TABLE cache_fixture (value)");
    noteCommittedSharedAuthStoreOwnership({ location: "state-db" }, env);
    const context = captureOpenClawStateWorkerContext({ env });
    const databasePath =
      source === "agent"
        ? path.join(agentDir, "openclaw-agent.sqlite")
        : context.admission.databasePath;
    const persisted = customStore(profileId, "persisted-fixture");
    reader.read.mockResolvedValue(readableRows(persisted));
    useAgentWorkerRows();
    vi.spyOn(sqliteRead, "readSharedAuthProfileRows").mockResolvedValue(readableRows(persisted));
    const selectedDir = source === "agent" ? agentDir : null;
    try {
      await load({}, selectedDir);
      await load({ profileId }, selectedDir);
      const identity = inspectDatabasePathIdentitySync(databasePath);
      if (!identity) {
        throw new Error("Missing fixture database identity");
      }
      const authority = captureAuthProfileCredentialAuthority(
        context,
        { identity: `${identity.key}:${identity.birthtime ?? ""}`, databasePath },
        profileId,
      );
      expect(authority.readCurrentCredential()).toEqual(persisted.profiles[profileId]);
      if (source === "agent") {
        expect(reader.read).toHaveBeenCalledOnce();
      }
    } finally {
      await Promise.all(revokeAgentDatabaseResources({ rootPath: root }));
    }
  },
);

it.each(["snapshot", "requested", "shared", "absent"] as const)(
  "prepares the %s provider from recorded facts without synchronous persisted reads",
  async (source) => {
    const profileId = "team:account";
    const store = (provider?: string): AuthProfileStore =>
      provider ? customStore(profileId, "fixture", provider) : { version: 1, profiles: {} };
    const overlay = vi.fn(() => store("overlay"));
    const { agentDir, runtime } = setup("provider-facts", overlay);
    reader.read.mockResolvedValueOnce(
      readableRows(store(source === "requested" ? "requested" : undefined)),
    );
    reader.read.mockResolvedValue(readableRows(store(source === "absent" ? undefined : "shared")));
    vi.spyOn(sqliteRead, "readSharedAuthProfileRows").mockResolvedValue(
      readableRows(store(source === "absent" ? undefined : "shared")),
    );
    if (source === "snapshot") {
      prepareSharedAuthStoreOwnershipForNative();
      setRuntimeAuthProfileStoreSnapshot(store("snapshot"), agentDir);
    }
    const syncRead = vi
      .spyOn(persistedStore, "loadPersistedAuthProfileStore")
      .mockImplementation(() => {
        throw new Error("synchronous persisted read");
      });
    await expect(runtime.prepareAuthProfileProvider({ agentDir, profileId })).resolves.toEqual({
      provider: source === "absent" ? undefined : source,
    });
    expect(syncRead).not.toHaveBeenCalled();
    expect(overlay).not.toHaveBeenCalled();
    if (source === "snapshot") {
      expect(reader.read).not.toHaveBeenCalled();
    }
  },
);

it("isolates cached credentials and state until an owner bookkeeping write invalidates them", async () => {
  const persisted: AuthProfileStore = {
    version: 1,
    profiles: {
      "custom:key": {
        type: "api_key",
        provider: "custom",
        keyRef: { source: "env", provider: "default", id: "CUSTOM_KEY" },
        metadata: { account: "original" },
      },
    },
  };
  const state = {
    order: { custom: ["custom:key"] },
    lastGood: { custom: "custom:key" },
    usageStats: { "custom:key": { errorCount: 1, failureCounts: { auth: 1 } } },
  };
  const overlay = vi.fn((store: AuthProfileStore) => {
    expect(store.profiles).toEqual(persisted.profiles);
    const key = store.profiles["custom:key"];
    if (key?.type !== "api_key") {
      throw new Error("fixture credential types changed");
    }
    key.keyRef!.id = "OVERLAY_KEY";
    key.metadata!.account = "overlay";
    return store;
  });
  const { agentDir, load } = setupWorker("cached-mutation", overlay);
  prepareSharedAuthStoreOwnershipForNative();
  reader.read.mockResolvedValue(readableRows(persisted, { status: "readable", raw: state }));
  for (let i = 0; i < 2; i++) {
    const store = await load();
    expect({ order: store.order, lastGood: store.lastGood, usageStats: store.usageStats }).toEqual(
      state,
    );
    store.order!.custom!.push("custom:oauth");
    store.lastGood!.custom = "custom:oauth";
    store.usageStats!["custom:key"]!.failureCounts!.auth = 9;
    delete store.profiles["custom:key"];
  }
  expect(overlay).toHaveBeenCalledTimes(2);
  expect(reader.read).toHaveBeenCalledTimes(1);
  noteRuntimeAuthProfileStorePersistedMutation(agentDir, {
    credentialsChanged: false,
    stateChanged: true,
    profileIds: [],
  });
  reader.read.mockResolvedValue(
    readableRows(persisted, {
      status: "readable",
      raw: { version: 1, lastGood: { custom: "custom:new" } },
    }),
  );
  await expect(load()).resolves.toMatchObject({ lastGood: { custom: "custom:new" } });
  expect(reader.read).toHaveBeenCalledTimes(2);
});

it("shares canonical rows while keeping scoped read-through credentials separate", async () => {
  const { agentDir, env, load } = setupWorker("scope-cache");
  reader.read.mockResolvedValue(readableRows());
  for (const key of ["fixture-one", "fixture-two"]) {
    const sharedStore = customStore("custom:key", key);
    const store = await authProfileRuntimeMode.run(
      { kind: "agent-dir", agentDir, env, sharedStore },
      () => load(),
    );
    expect(store.profiles["custom:key"]).toEqual(sharedStore.profiles["custom:key"]);
  }
  expect(reader.read).toHaveBeenCalledOnce();
});

function createCacheDatabase(agentDir: string): void {
  fs.mkdirSync(agentDir, { recursive: true });
  using database = openNodeSqliteDatabase(path.join(agentDir, "openclaw-agent.sqlite"));
  database.exec("CREATE TABLE cache_fixture (value)");
}

it.each([false, true])(
  "rechecks retired files after an inherited read with populated local SQLite: %s",
  async (populated) => {
    const { root, agentDir: localDir, load } = setupWorker("migration");
    const inheritedDir = path.join(root, "agents/main/agent");
    createCacheDatabase(inheritedDir);
    fs.mkdirSync(localDir, { recursive: true });
    const local = populated
      ? customStore("custom:local", "fixture-local")
      : { version: 1, profiles: {} };
    const inheritedReadStarted = createDeferredCore();
    const inheritedRows = createDeferredCore<AuthProfileRowRead>();
    reader.read.mockResolvedValueOnce(readableRows(local));
    reader.read.mockImplementationOnce(() => {
      inheritedReadStarted.resolve();
      return inheritedRows.promise;
    });
    const inherited = readableRows(customStore("custom:inherited", "fixture-inherited"));
    const legacyPath = path.join(localDir, "auth-profiles.json");
    const read = vi.spyOn(fs, "readFileSync");
    const loading = load({ inheritedAuthDir: inheritedDir });
    try {
      await Promise.race([
        inheritedReadStarted.promise,
        loading.then(() => {
          throw new Error("Auth read completed before the inherited read barrier");
        }),
      ]);
      fs.writeFileSync(legacyPath, JSON.stringify(customStore("custom:legacy", "fixture-legacy")));
      await fileState.refreshAuthProfileFileState();
      inheritedRows.resolve(inherited);
      if (populated) {
        await expect(loading).resolves.toMatchObject({ profiles: local.profiles });
      } else {
        await expect(loading).rejects.toMatchObject({ code: "AUTH_PROFILE_MIGRATION_REQUIRED" });
      }
      expect(reader.read).toHaveBeenCalledTimes(2);
      expect(read.mock.calls.filter(([file]) => file === legacyPath)).toEqual([]);
    } finally {
      inheritedRows.resolve(inherited);
      await Promise.allSettled([inheritedRows.promise, loading]);
    }
  },
);

it("rejects a revoked read before publishing host migration facts", async () => {
  const revoked = new Error("read owner revoked before host continuation");
  let active = true;
  reader.read.mockImplementation(async () => {
    active = false;
    return readableRows();
  });
  reader.assertCurrent.mockImplementation(() => {
    if (!active) {
      throw revoked;
    }
  });
  const migrationCandidates = vi
    .spyOn(migration, "assertAuthProfileMigrationCandidates")
    .mockImplementation(() => {});
  const overlayExternalAuthProfiles = vi.fn((store: AuthProfileStore) => store);
  const runtime = createRuntime(overlayExternalAuthProfiles);

  await expect(
    runtime.loadAuthProfileStoreForRuntimeAsync("/fixture/agent", {
      inheritedAuthDir: "/fixture/agent",
      readOnly: true,
    }),
  ).rejects.toBe(revoked);

  expect(migrationCandidates).not.toHaveBeenCalled();
  expect(overlayExternalAuthProfiles).not.toHaveBeenCalled();
});

it.each(["matching inherited", "unrelated inherited", "selected"] as const)(
  "retains local auth only for a recorded %s database refusal",
  async (refusedOwner) => {
    const root = "/fixture/async-auth-inheritance";
    const localDir = `${root}/agents/worker/agent`;
    const inheritedDir = `${root}/agents/main/agent`;
    const inheritedPath = `${inheritedDir}/openclaw-agent.sqlite`;
    const env = { OPENCLAW_STATE_DIR: root };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const local = customStore("custom:local");
    const unreadable: AuthProfileRowRead = {
      store: { status: "unreadable" },
      state: { status: "missing", reason: "row" },
      cacheable: true,
    };
    reader.read
      .mockResolvedValueOnce(
        refusedOwner === "selected" ? { ...unreadable, cacheable: false } : readableRows(local),
      )
      .mockResolvedValue(unreadable);
    recordAgentDatabaseAdmissions(
      [
        createAgentDatabaseInspectionRefusal({
          agentId: refusedOwner === "selected" ? "worker" : "main",
          paths: [
            refusedOwner === "selected"
              ? `${localDir}/openclaw-agent.sqlite`
              : refusedOwner === "matching inherited"
                ? inheritedPath
                : `${root}/unrelated.sqlite`,
          ],
          reason: "Synthetic admission refusal.",
        }),
      ],
      { env, source: "startup" },
    );
    const runtime = createRuntime();
    try {
      const result = runtime.loadAuthProfileStoreForRuntimeAsync(localDir, {
        inheritedAuthDir: inheritedDir,
        readOnly: true,
        externalCli: { mode: "none" },
      });
      if (refusedOwner === "matching inherited") {
        expect((await result).profiles).toEqual(local.profiles);
      } else {
        await expect(result).rejects.toBeInstanceOf(AuthProfileStoreUnreadableError);
      }
    } finally {
      recordAgentDatabaseAdmissions([], { env, source: "startup" });
    }
  },
);

it("loads cold runtime credentials without synchronous legacy-source probes", async () => {
  const { root, agentDir, load } = setup("cold-source-probes");
  createCacheDatabase(agentDir);
  vi.mocked(sqliteRead.prepareAgentAuthProfileRowsRead).mockRestore();
  const exists = vi.spyOn(fs, "existsSync");
  const stat = vi.spyOn(fs, "statSync");
  const realpath = vi.spyOn(fs.realpathSync, "native");
  syncBuiltinESMExports();
  try {
    expect((await load()).profiles).toEqual({});
    for (const spy of [exists, stat, realpath]) {
      expect(spy.mock.calls.filter(([file]) => String(file).startsWith(agentDir))).toEqual([]);
    }
  } finally {
    await Promise.all(revokeAgentDatabaseResources({ rootPath: root }));
  }
});

it("admits cold legacy provider diagnostics without synchronous file reads", async () => {
  const { agentDir, load } = setup("legacy-provider-admission");
  fs.mkdirSync(agentDir, { recursive: true });
  const legacyPath = path.join(agentDir, "auth-profiles.json");
  reader.read.mockResolvedValue(readableRows());
  const read = vi.spyOn(fs, "readFileSync");
  for (const provider of ["custom", "second"]) {
    fs.writeFileSync(
      legacyPath,
      JSON.stringify(customStore(`${provider}:legacy`, "synthetic", provider)),
    );
    await expect(load({ migrationProvider: "unrelated" })).resolves.toMatchObject({ profiles: {} });
  }
  fs.unlinkSync(legacyPath);
  for (const provider of ["custom", "second"]) {
    await expect(load({ migrationProvider: provider })).rejects.toMatchObject({
      code: "AUTH_PROFILE_MIGRATION_REQUIRED",
      affectedProviders: ["custom", "second"],
    });
  }
  expect(read.mock.calls.filter(([file]) => file === legacyPath)).toEqual([]);
});

it("does not discover restored legacy files from a completed reader's former OAuth scope", async () => {
  const { root, load } = setup("legacy-scope-retirement");
  const agentDir = path.join(root, "agents/main/agent");
  createCacheDatabase(agentDir);
  useAgentWorkerRows();
  reader.read.mockResolvedValue(readableRows());
  const previousOAuth = path.join(root, "previous-oauth");
  const currentOAuth = path.join(root, "current-oauth");
  for (const directory of [previousOAuth, currentOAuth]) {
    fs.mkdirSync(directory);
    vi.stubEnv("OPENCLAW_OAUTH_DIR", directory);
    await load({ inheritedAuthDir: agentDir }, agentDir);
  }
  fs.writeFileSync(path.join(previousOAuth, "oauth.json"), "{}");
  await fileState.refreshAuthProfileFileState();
  await expect(load({ inheritedAuthDir: agentDir }, agentDir)).resolves.toMatchObject({
    profiles: {},
  });
});

it("does not publish a migration refusal after its reader retires during metadata IO", async () => {
  const { root, agentDir, load } = setupWorker("legacy-metadata-retirement");
  const legacyPath = path.join(agentDir, "auth-profiles.json");
  fs.writeFileSync(legacyPath, JSON.stringify(customStore("custom:legacy")));
  reader.read.mockResolvedValue(readableRows());
  const entered = createDeferredCore();
  const release = createDeferredCore();
  const read = fs.promises.readFile;
  vi.spyOn(fs.promises, "readFile").mockImplementation(async (...args) => {
    if (args[0] === legacyPath) {
      entered.resolve();
      await release.promise;
    }
    return read(...args);
  });
  const pending = load({ migrationProvider: "unrelated" });
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => {
        throw new Error("Metadata admission was skipped");
      }),
    ]);
    const retirement = Promise.all(revokeAgentDatabaseResources({ rootPath: root }));
    release.resolve();
    await expect(pending).rejects.toThrow();
    await retirement;
    expect(() =>
      migration.assertAuthProfileMigrationStateAtDatabasePath(
        path.join(agentDir, "openclaw-agent.sqlite"),
        "custom",
      ),
    ).not.toThrow();
  } finally {
    release.resolve();
    await Promise.allSettled([pending]);
  }
});

it("refuses a cold runtime read retired during registry discovery", async () => {
  const { root, agentDir, load } = setupWorker("registry-retirement");
  reader.read.mockResolvedValue(readableRows(customStore("custom:account")));
  const admission = vi.spyOn(fileState, "captureAuthProfileFileIdentityAsync");
  const entered = createDeferredCore();
  const release = createDeferredCore();
  const realpath = fs.promises.realpath;
  vi.spyOn(fs.promises, "realpath").mockImplementation(async (...args) => {
    if (String(args[0]) === agentDir) {
      entered.resolve();
      await release.promise;
    }
    return Reflect.apply(realpath, fs.promises, args);
  });
  const loading = load();
  void loading.catch(() => {});
  try {
    await Promise.race([
      entered.promise,
      loading.then(() => {
        throw new Error("Runtime read did not enter cold registry discovery");
      }),
    ]);
    const closing = Promise.all(
      revokeAgentDatabaseResources({ path: path.join(agentDir, "openclaw-agent.sqlite") }),
    );
    release.resolve();
    await closing;
    await expect(loading).rejects.toThrow(/closed|revoked/);
    expect(reader.read).not.toHaveBeenCalled();
    expect(admission).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await Promise.allSettled([loading]);
    await Promise.all(revokeAgentDatabaseResources({ rootPath: root }));
  }
});
