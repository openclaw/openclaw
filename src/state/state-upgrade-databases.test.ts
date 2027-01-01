import childProcess, { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { noteCommittedSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../agents/sandbox/shared.js";
import { formatErrorMessage } from "../infra/errors.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { SQLITE_READONLY_CHILD_ARG } from "../infra/runtime-process-entrypoints.js";
import { readMainDatabasePosixLocks } from "../infra/sqlite-posix-locks.test-support.js";
import * as sqliteWorker from "../infra/sqlite-readonly-worker.js";
import { SQLITE_SNAPSHOT_PREFIX } from "../infra/sqlite-snapshot-retirement.js";
import * as sqliteSource from "../infra/sqlite-snapshot-source.js";
import { detectSharedAuthStoreMigration } from "../infra/state-migrations.shared-auth-store.js";
import {
  isAgentDatabaseCorruptionRefusal,
  listAgentDatabaseAdmissionRefusals,
  readAgentDatabaseCorruption,
} from "./agent-database-admission.js";
import { withArtifactPreservingStateReads } from "./artifact-preserving-state-reads.js";
import { seedLegacyAgentFixture } from "./openclaw-agent-db.test-support.js";
import {
  AGENT_MEMBER_ACCESS_SCHEMA_VERSION,
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";
import {
  discoverDatabases,
  hasLegacyStateSources,
  preflightStateUpgrade,
} from "./state-upgrade-databases.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(["external", "logs", "tmp", "npm", "node_modules", "git-install", "deep", "symlink"])(
  "refuses an uncovered %s store only when its reader floor rises",
  async (layout) => {
    const root = dirs.make("state-boundary-");
    const outside = dirs.make("state-boundary-external-");
    const agentId = ["external", "deep", "symlink"].includes(layout) ? "main" : layout;
    const file =
      layout === "external"
        ? path.join(outside, "openclaw-agent.sqlite")
        : path.join(
            root,
            "agents",
            agentId,
            "agent",
            ...(layout === "deep" ? ["a", "b"] : []),
            "openclaw-agent.sqlite",
          );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (layout === "symlink") {
      fs.rmdirSync(path.dirname(file));
      fs.symlinkSync(outside, path.dirname(file), "junction");
    }
    {
      using db = new DatabaseSync(file);
      db.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION}`);
    }
    const shared = path.join(root, "state", "openclaw.sqlite");
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    const env = { OPENCLAW_STATE_DIR: root };
    {
      using db = new DatabaseSync(shared);
      db.exec(OPENCLAW_STATE_SCHEMA_SQL);
      db.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION}`);
      db.prepare("INSERT INTO agent_databases VALUES (?, ?, ?, 1, 0)").run(
        agentId,
        file,
        OPENCLAW_AGENT_SCHEMA_VERSION,
      );
    }
    await preflightStateUpgrade(env, {});
    {
      using db = new DatabaseSync(shared);
      db.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION - 1}`);
    }
    await preflightStateUpgrade(env, {});
    {
      using db = new DatabaseSync(file);
      db.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION - 1}`);
    }
    await preflightStateUpgrade(env, {});
    {
      using db = new DatabaseSync(file);
      db.exec(`PRAGMA user_version = ${AGENT_MEMBER_ACCESS_SCHEMA_VERSION - 1}`);
    }
    await preflightStateUpgrade(env, {});
    {
      using db = new DatabaseSync(file);
      db.exec(`PRAGMA user_version = ${AGENT_MEMBER_ACCESS_SCHEMA_VERSION - 2}`);
    }
    const before = fs.readFileSync(file);
    await expect(preflightStateUpgrade(env, {})).rejects.toThrow(/cannot restore.*Move.*retry/is);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.readdirSync(root).some((name) => name.startsWith(".upgrade-"))).toBe(false);
  },
);

it.each(["closed", "empty-wal", "live"])(
  "inventories a %s WAL database without changing source artifacts",
  async (mode) => {
    const root = dirs.make("state-boundary-wal-");
    const file = path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const writer = new DatabaseSync(file);
    try {
      writer.exec("PRAGMA journal_mode = WAL");
      writer.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION - 1}`);
      if (mode !== "live") {
        writer.close();
        if (mode === "empty-wal") {
          fs.writeFileSync(`${file}-wal`, "");
        }
      }
      const artifacts = () =>
        Object.fromEntries(
          fs.readdirSync(path.dirname(file)).map((name) => [
            name,
            createHash("sha256")
              .update(fs.readFileSync(path.join(path.dirname(file), name)))
              .digest("hex"),
          ]),
        );
      const before = artifacts();
      const { targets } = await withArtifactPreservingStateReads(() =>
        discoverDatabases(root, {}, { OPENCLAW_STATE_DIR: root }),
      );
      expect(targets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "agent",
            path: file,
            version: OPENCLAW_AGENT_SCHEMA_VERSION - 1,
          }),
        ]),
      );
      expect(artifacts()).toEqual(before);
    } finally {
      if (mode === "live") {
        writer.close();
      }
    }
  },
);

it("inspects current stores on ordinary boot without allocating a private whole-file image", async () => {
  const root = dirs.make("state-boundary-current-");
  const file = path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  {
    using db = new DatabaseSync(file);
    db.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION}`);
  }
  const prepare = vi.spyOn(sqliteSource, "prepareSqliteReadOnlyLocation");
  const { targets } = await discoverDatabases(root, {}, { OPENCLAW_STATE_DIR: root });
  expect(targets).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: file, version: OPENCLAW_AGENT_SCHEMA_VERSION }),
    ]),
  );
  expect(prepare).not.toHaveBeenCalled();
});

function seedCorruptAgentStore(prefix: string) {
  const root = dirs.make(prefix);
  const env = { OPENCLAW_STATE_DIR: root };
  const healthy = path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite");
  const corrupt = path.join(root, "agents", "beta", "agent", "openclaw-agent.sqlite");
  fs.mkdirSync(path.dirname(healthy), { recursive: true });
  fs.mkdirSync(path.dirname(corrupt), { recursive: true });
  {
    using db = new DatabaseSync(healthy);
    db.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION}`);
  }
  fs.writeFileSync(corrupt, Buffer.alloc(8192, 0x5a));
  return { root, env, healthy, corrupt };
}

it("keeps update discovery strict for a corrupt agent store", async () => {
  const { root, env, corrupt } = seedCorruptAgentStore("state-boundary-strict-");
  await expect(discoverDatabases(root, {}, env)).rejects.toThrow(
    `Cannot inspect database ${corrupt}. Stop the Gateway, back up this database and its SQLite sidecars, then run "openclaw doctor --session-sqlite recover --session-sqlite-agent beta"`,
  );
  await expect(preflightStateUpgrade(env, {})).rejects.toThrow(
    `Cannot inspect database ${corrupt}`,
  );
  expect(listAgentDatabaseAdmissionRefusals({ env })).toEqual([]);
});

it("skips a corrupt agent store at Gateway start with one typed refusal", async () => {
  const { root, env, healthy, corrupt } = seedCorruptAgentStore("state-boundary-corrupt-");
  const opens = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase");
  const corruptOpens = () => opens.mock.calls.filter(([file]) => file === corrupt).length;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { targets } = await discoverDatabases(root, {}, env, { skipCorruptAgentStores: true });
    expect(targets.map((target) => target.path)).toContain(healthy);
    expect(targets.map((target) => target.path)).not.toContain(corrupt);
    expect(corruptOpens()).toBe(1);
  }
  const refusals = listAgentDatabaseAdmissionRefusals({ env });
  expect(refusals).toEqual([
    expect.objectContaining({
      agentId: "beta",
      reason: expect.stringContaining(`database ${corrupt} is corrupt`),
      repairHint: expect.stringContaining(
        "openclaw doctor --session-sqlite recover --session-sqlite-agent beta",
      ),
    }),
  ]);
  expect(isAgentDatabaseCorruptionRefusal(refusals[0]!)).toBe(true);
  expect(readAgentDatabaseCorruption(corrupt)?.refusal).toBe(refusals[0]);
});

function openCurrentStores(root: string, sql: string) {
  function open(id: string) {
    const file =
      id === "state"
        ? path.join(root, "state", "openclaw.sqlite")
        : path.join(root, "agents", id, "agent", "openclaw-agent.sqlite");
    const version = id === "state" ? OPENCLAW_STATE_SCHEMA_VERSION : OPENCLAW_AGENT_SCHEMA_VERSION;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec(`${sql}; ${id === "state" ? OPENCLAW_STATE_SCHEMA_SQL : ""}`);
    db.exec(`PRAGMA user_version = ${version}`);
    return { file, db, version };
  }
  const state = open("state");
  const main = open("main");
  const catalogs = [state, main, open("openclaw"), open("crestodian")];
  return {
    state,
    main,
    stores: catalogs.map(({ db }) => db),
    expected: new Map(catalogs.map(({ file, version }) => [file, version])),
  };
}

it("skips a corrupt legacy main auth source at Gateway start beside a fresh agent", async () => {
  const root = dirs.make("state-boundary-legacy-main-corrupt-");
  const { state, main, stores } = openCurrentStores(root, "CREATE TABLE rig (v)");
  state.db
    .prepare("INSERT INTO config_machine_state VALUES ('auth.sharedStore', ?, 1)")
    .run(JSON.stringify({ location: "legacy-main" }));
  stores.forEach((db) => db.close());
  fs.writeFileSync(main.file, Buffer.alloc(4096, "X"));
  const env = { OPENCLAW_STATE_DIR: root };
  const config = { agents: { entries: { main: {}, pending: {} } } };
  await expect(discoverDatabases(root, config, env)).rejects.toThrow("Cannot inspect database");
  const { targets } = await discoverDatabases(root, config, env, { skipCorruptAgentStores: true });
  expect(targets.map((target) => target.path)).not.toContain(main.file);
  expect(listAgentDatabaseAdmissionRefusals({ env })).toEqual([
    expect.objectContaining({ agentId: "main" }),
  ]);
});

it("keeps a moved main agent available when its old default auth store is corrupt", async () => {
  const root = dirs.make("state-boundary-legacy-main-moved-");
  const { state, main, stores } = openCurrentStores(root, "CREATE TABLE rig (v)");
  state.db
    .prepare("INSERT INTO config_machine_state VALUES ('auth.sharedStore', ?, 1)")
    .run(JSON.stringify({ location: "legacy-main" }));
  stores.forEach((db) => db.close());
  const movedDir = path.join(root, "moved-main");
  seedAgentStore(path.join(movedDir, "openclaw-agent.sqlite"));
  seedAgentStore(main.file, true);
  const leftover = fs.readFileSync(main.file);
  const env = { OPENCLAW_STATE_DIR: root };
  const config = {
    session: { store: path.join(root, "moved-sessions", "{agentId}.sqlite") },
    agents: { entries: { main: { agentDir: movedDir }, pending: {} } },
  };

  noteCommittedSharedAuthStoreOwnership({ location: "legacy-main" }, env);

  const detected = await detectSharedAuthStoreMigration({
    stateDir: root,
    env,
    config,
    doctorOnlyStateMigrations: true,
    skipCorruptAgentStores: true,
  });
  expect(detected).toMatchObject({ sourcePath: main.file, hasLegacy: false });
  expect(detected.refusal).toBeUndefined();
  const inventory = await discoverDatabases(root, config, env, { skipCorruptAgentStores: true });
  await expect(hasLegacyStateSources(root, config, env, inventory)).resolves.toBe(false);

  expect(listAgentDatabaseAdmissionRefusals({ env })).toEqual([]);
  expect(fs.readFileSync(main.file)).toEqual(leftover);
});

it("inventories live stores in place during the update check while a writer commits", async () => {
  const root = dirs.make("state-boundary-in-place-");
  const sql = "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE rig (v)";
  const { stores, main, expected } = openCurrentStores(root, sql);
  try {
    const statSync = fs.statSync;
    vi.spyOn(fs, "statSync").mockImplementation(((...args: Parameters<typeof statSync>) => {
      main.db.exec("INSERT INTO rig VALUES (1)");
      return statSync(...args);
    }) as typeof statSync);
    const prepare = vi.spyOn(sqliteSource, "prepareSqliteReadOnlyLocation");
    const { targets } = await preflightStateUpgrade({ OPENCLAW_STATE_DIR: root }, {});
    expect(prepare).not.toHaveBeenCalled();
    expect(main.db.prepare("SELECT count(*) AS n FROM rig").get()).not.toEqual({ n: 0 });
    expect(new Map(targets.map((target) => [target.path, target.version]))).toEqual(expected);
  } finally {
    stores.forEach((db) => db.close());
  }
});

function createCustomPreviewStore() {
  const root = fs.realpathSync(dirs.make("state-preview-custom-"));
  const store = path.join(root, "history.sqlite");
  {
    using db = new DatabaseSync(store);
    seedLegacyAgentFixture(db, "main");
    db.exec("PRAGMA journal_mode = WAL");
  }
  const before = fs.readFileSync(store);
  const discover = () =>
    discoverDatabases(
      root,
      { session: { store: path.join(root, "history.json") } },
      { OPENCLAW_STATE_DIR: root },
    );
  const expectUnchanged = () => {
    expect(fs.readFileSync(store)).toEqual(before);
    expect(fs.readdirSync(root).filter((name) => name.startsWith("history."))).toEqual([
      "history.sqlite",
    ]);
  };
  return { store, discover, expectUnchanged };
}

it.skipIf(process.platform === "win32" || process.platform === "android")(
  "checks the temporary parent before opening either kind of preview snapshot",
  async () => {
    const { store, discover, expectUnchanged } = createCustomPreviewStore();
    const base = fs.realpathSync(dirs.make("state-preview-parent-"));
    const parent = path.join(base, "volume", "tmp");
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    fs.chmodSync(parent, 0o770);
    const alias = path.join(base, "alias");
    fs.symlinkSync(parent, alias, "dir");
    const relative = path.relative(process.cwd(), alias);
    vi.stubEnv("TMPDIR", relative);
    const options = { temporary: true, agentDatabases: true } as const;
    const prepare = () => sqliteSource.prepareArtifactPreservingSqliteRead(store);
    const refused = /writable by group or others.*set TMPDIR/s;
    await expect(withArtifactPreservingStateReads(discover, options)).rejects.toThrow(refused);
    await expect(withArtifactPreservingStateReads(prepare, options)).rejects.toThrow(refused);
    const missing = `${relative}/../missing`;
    vi.stubEnv("TMPDIR", missing);
    await expect(withArtifactPreservingStateReads(discover, options)).rejects.toThrow(
      `snapshot staging root ${missing}:`,
    );
    expect(fs.readdirSync(parent)).toEqual([]);

    fs.chmodSync(parent, 0o1770);
    vi.stubEnv("TMPDIR", `${relative}/../tmp`);
    const allocate = vi.spyOn(fs, "mkdtempSync");
    const lstatSync = fs.lstatSync;
    const foreignUid = process.geteuid?.() === 1 ? 2 : 1;
    const foreign = vi.spyOn(fs, "lstatSync").mockImplementation(((
      ...args: Parameters<typeof lstatSync>
    ) => {
      const stat = lstatSync(...args);
      if (stat && args[0] === parent) {
        Object.assign(stat, { uid: foreignUid });
      }
      return stat;
    }) as typeof lstatSync);
    const ownership = /owned by root or the current user.*set TMPDIR/s;
    for (const preview of [discover, prepare]) {
      const result = withArtifactPreservingStateReads(() => preview(), options);
      await expect(result).rejects.toThrow(ownership);
      await expect(result).rejects.toThrow(`snapshot staging root ${parent}:`);
    }
    expect(allocate).not.toHaveBeenCalledWith(path.join(parent, SQLITE_SNAPSHOT_PREFIX));
    expect(fs.readdirSync(parent)).toEqual([]);
    expectUnchanged();
    foreign.mockRestore();
    for (const preview of [discover, prepare]) {
      allocate.mockClear();
      await withArtifactPreservingStateReads(async () => {
        await preview();
        const snapshot = sqliteSource.getArtifactPreservingSqliteRead(store);
        expect(snapshot?.canonicalPath.startsWith(parent + path.sep)).toBe(true);
      }, options);
      expect(allocate).toHaveBeenCalledWith(path.join(parent, SQLITE_SNAPSHOT_PREFIX));
      expect(fs.readdirSync(parent)).toEqual([]);
      expectUnchanged();
    }
  },
);

it("refuses a custom store preview when the staging ownership file cannot fit", async () => {
  const { discover, expectUnchanged } = createCustomPreviewStore();
  const write = fs.writeFileSync;
  const failed: string[] = [];
  vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
    if (path.basename(String(file)) === "owner.sqlite") {
      failed.push(path.dirname(String(file)));
      throw Object.assign(new Error("ownership file full"), { code: "ENOSPC" });
    }
    write(file, data, options);
  });
  await expect(
    withArtifactPreservingStateReads(discover, { agentDatabases: true, temporary: true }),
  ).rejects.toThrow(/ownership file full.*free disk space/);
  expect(failed).toHaveLength(1);
  expect(fs.existsSync(failed[0]!)).toBe(false);
  expectUnchanged();
});

it("stops preview when the worker cannot stage an unregistered custom store", async () => {
  const { store, discover, expectUnchanged } = createCustomPreviewStore();
  const run = sqliteWorker.runSqliteReadOnlyWorkerSync;
  const roots: string[] = [];
  vi.spyOn(sqliteWorker, "runSqliteReadOnlyWorkerSync").mockImplementation(
    (pathname, stagingRoot, mode, identity, copyOnly) => {
      if (pathname === store && mode === "sync" && stagingRoot) {
        expect(copyOnly).toBe(true);
        roots.push(stagingRoot);
        const blocked = path.join(stagingRoot, "not-a-directory");
        fs.writeFileSync(blocked, "");
        try {
          return run(pathname, blocked, mode, identity, copyOnly);
        } finally {
          fs.unlinkSync(blocked);
        }
      }
      return run(pathname, stagingRoot, mode, identity, copyOnly);
    },
  );
  await expect(
    withArtifactPreservingStateReads(discover, { agentDatabases: true, temporary: true }),
  ).rejects.toThrow("creating its private snapshot");
  expect(roots).toHaveLength(1);
  expect(fs.existsSync(roots[0]!)).toBe(false);
  expectUnchanged();
});

it.each([
  ["missing runtime", "failed to start", "ENOENT"],
  ["timeout", "timed out", "ETIMEDOUT"],
  ["exit", "exited with code 1", undefined],
] as const)("stops custom preview after a worker %s", async (reason, message, code) => {
  const { store, discover, expectUnchanged } = createCustomPreviewStore();
  const roots: string[] = [];
  const spawn = childProcess.spawnSync;
  vi.spyOn(childProcess, "spawnSync").mockImplementation((command, args, options) => {
    const i = args?.indexOf(SQLITE_READONLY_CHILD_ARG) ?? -1;
    if (!args || i < 0 || args[i + 1] !== "sync" || args[i + 2] !== store) {
      return spawn(command, args, options);
    }
    expect(args[i + 5]).toBe("copy-only");
    const root = args[i + 3]!;
    roots.push(root);
    if (reason === "missing runtime") {
      return spawn(path.join(root, "missing-node"), args, options);
    }
    if (reason === "timeout") {
      return spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
        ...options,
        timeout: 100,
      });
    }
    return spawn(process.execPath, ["-e", "process.exit(1)"], options);
  });
  await expect(
    withArtifactPreservingStateReads(discover, { agentDatabases: true, temporary: true }),
  ).rejects.toMatchObject({
    message: expect.stringContaining(message),
    ...(code ? { cause: expect.objectContaining({ code }) } : {}),
  });
  expect(roots).toHaveLength(1);
  expect(fs.existsSync(roots[0]!)).toBe(false);
  expectUnchanged();
});

it("refuses preview when a custom store cannot stabilize", async () => {
  const { store, discover, expectUnchanged } = createCustomPreviewStore();
  const { SqliteReadOnlyInspectionContentionError } =
    await import("../infra/sqlite-readonly-worker-protocol.js");
  const run = sqliteWorker.runSqliteReadOnlyWorkerSync;
  const busy = new SqliteReadOnlyInspectionContentionError("changed during copy");
  vi.spyOn(sqliteWorker, "runSqliteReadOnlyWorkerSync").mockImplementation((pathname, ...args) => {
    if (pathname === store) {
      throw busy;
    }
    return run(pathname, ...args);
  });
  await expect(
    withArtifactPreservingStateReads(discover, { agentDatabases: true, temporary: true }),
  ).rejects.toBe(busy);
  expectUnchanged();
});

function createFreshPreviewStore() {
  const root = fs.realpathSync(dirs.make("state-preview-inventory-"));
  const { state, stores } = openCurrentStores(root, "CREATE TABLE rig (v)");
  stores.forEach((db) => db.close());
  const before = fs.readFileSync(state.file);
  const files = fs.readdirSync(path.dirname(state.file)).toSorted();
  return {
    discover: () => discoverDatabases(root, {}, { OPENCLAW_STATE_DIR: root }),
    expectUnchanged: () => {
      expect(fs.readFileSync(state.file)).toEqual(before);
      expect(fs.readdirSync(path.dirname(state.file)).toSorted()).toEqual(files);
    },
  };
}

it.each([
  ["owner", "open", 14],
  ["owner", "read", 10],
  ["owner", "open", 13],
  ["owner", "read", 13],
  ["retained", "open", 13],
  ["retained", "read", 13],
  ["fresh", "open", 13],
  ["fresh", "read", 13],
] as const)(
  "stops preview on %s image %s error %i without changing the source",
  async (target, phase, errcode) => {
    const { discover, expectUnchanged } =
      target === "fresh" ? createFreshPreviewStore() : createCustomPreviewStore();
    const open = nodeSqlite.openNodeSqliteDatabase;
    const error = Object.assign(new Error("private storage unavailable"), {
      code: "ERR_SQLITE_ERROR",
      errcode,
    });
    const locations: string[] = [];
    vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation(
      (location, options, identity) => {
        if (!options?.readOnly || path.basename(location) !== "database.sqlite") {
          return open(location, options, identity);
        }
        locations.push(location);
        if (target === "retained" && locations.length === 1) {
          return open(location, options, identity);
        }
        if (phase === "open") {
          throw error;
        }
        const db = open(location, options, identity);
        vi.spyOn(db, "prepare").mockImplementation(() => {
          throw error;
        });
        return db;
      },
    );
    const result = withArtifactPreservingStateReads(discover, {
      agentDatabases: true,
      temporary: true,
    });
    if (errcode === 13) {
      await expect(result).rejects.toMatchObject({
        cause: error,
        message: expect.stringContaining("free disk space/quota"),
      });
      const selector = process.platform === "win32" ? "TEMP" : "TMPDIR";
      await expect(result).rejects.toThrow(`set ${selector} to a writable filesystem`);
      const parent =
        process.platform === "win32" ? path.resolve(tmpdir()) : fs.realpathSync.native(tmpdir());
      await expect(result).rejects.toThrow(`snapshot staging root ${parent}:`);
    } else {
      await expect(result).rejects.toBe(error);
    }
    expect(locations).toHaveLength(target === "retained" ? 2 : 1);
    expect(new Set(locations).size).toBe(1);
    expect(fs.existsSync(locations[0]!)).toBe(false);
    expectUnchanged();
  },
);

it("inspects the same temporary image that resolved the custom store owner", async () => {
  const { store, discover, expectUnchanged } = createCustomPreviewStore();
  const prepare = vi.spyOn(sqliteSource, "prepareSqliteReadOnlyLocation");
  const image = await withArtifactPreservingStateReads(
    async () => {
      const inventory = await discover();
      expect(inventory.targets).toContainEqual(
        expect.objectContaining({ path: store, agentId: "main", version: 24 }),
      );
      const retained = sqliteSource.getArtifactPreservingSqliteRead(store);
      if (!retained) {
        throw new Error("Custom owner lookup did not retain its snapshot");
      }
      expect(prepare.mock.calls.map(([file]) => file)).not.toContain(store);
      return retained.canonicalPath;
    },
    { agentDatabases: true, temporary: true },
  );
  expect(fs.existsSync(image)).toBe(false);
  expectUnchanged();
});

it("keeps best-effort journal cleanup distinct from strict preview cleanup", async () => {
  const root = dirs.make("state-boundary-journal-cleanup-");
  const { main, stores, expected } = openCurrentStores(root, "CREATE TABLE rig (v)");
  stores.forEach((db) => db.close());
  const journal = `${main.file}-journal`;
  const header = Buffer.alloc(512);
  fs.writeFileSync(journal, header);
  const cleanup = vi.fn(async () => false);
  const prepare = sqliteSource.prepareSqliteReadOnlyLocation;
  vi.spyOn(sqliteSource, "prepareSqliteReadOnlyLocation").mockImplementation(
    async (file, options) => {
      const snapshot = await prepare(file, options);
      if (file !== main.file) {
        return snapshot;
      }
      return {
        ...snapshot,
        cleanupAsync: async () => {
          await snapshot.cleanupAsync();
          return cleanup();
        },
      };
    },
  );
  const discover = () => discoverDatabases(root, {}, { OPENCLAW_STATE_DIR: root });
  const inventory = await discover();
  expect(new Map(inventory.targets.map((target) => [target.path, target.version]))).toEqual(
    expected,
  );
  expect(cleanup).toHaveBeenCalledOnce();
  const failure = new Error("cleanup rejected");
  cleanup.mockRejectedValueOnce(failure);
  await expect(discover()).rejects.toBe(failure);
  await expect(
    withArtifactPreservingStateReads(discover, { temporary: true, agentDatabases: true }),
  ).rejects.toThrow("SQLite snapshot cleanup failed");
  expect(cleanup).toHaveBeenCalledTimes(3);
  expect(fs.readFileSync(journal)).toEqual(header);
});

it("reports failed snapshot cleanup alongside corrupt preview reads", async () => {
  const root = dirs.make("state-boundary-preview-cleanup-");
  const { main, stores } = openCurrentStores(root, "CREATE TABLE rig (v)");
  stores.forEach((db) => db.close());
  const before = fs.readFileSync(main.file);
  const read = Object.assign(new Error("invalid private schema"), { code: "SQLITE_CORRUPT" });
  const cleanup = Object.assign(new Error("unlink refused"), { code: "EACCES" });
  const prepare = sqliteSource.prepareSqliteReadOnlyLocation;
  const open = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase");
  vi.spyOn(sqliteSource, "prepareSqliteReadOnlyLocation").mockImplementation(
    async (file, options) => {
      const snapshot = await prepare(file, options);
      if (file !== main.file) {
        return snapshot;
      }
      open.mockImplementationOnce((location) => {
        expect(location).toBe(snapshot.location);
        expect(location).not.toBe(file);
        throw read;
      });
      return {
        ...snapshot,
        cleanupAsync: async () => {
          await snapshot.cleanupAsync();
          throw cleanup;
        },
      };
    },
  );
  const failure = await withArtifactPreservingStateReads(
    () => discoverDatabases(root, {}, { OPENCLAW_STATE_DIR: root }),
    { temporary: true, agentDatabases: true },
  ).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure).toMatchObject({ cause: read, errors: [read, cleanup] });
  expect(formatErrorMessage(failure)).toMatch(
    /invalid private schema.*SQLite snapshot cleanup failed.*EACCES/,
  );
  expect(fs.readFileSync(main.file)).toEqual(before);
});

it.each([
  { legacyAuthScan: false, symlink: false },
  { legacyAuthScan: true, symlink: false },
  { legacyAuthScan: false, symlink: true },
  { legacyAuthScan: true, symlink: true },
])(
  "still inspects a hot rollback journal through a private copy (legacy-auth scan: $legacyAuthScan, symlink: $symlink)",
  async ({ legacyAuthScan, symlink }) => {
    const root = dirs.make("state-boundary-hot-journal-");
    const { state, main, stores, expected } = openCurrentStores(root, "CREATE TABLE rig (b BLOB)");
    if (legacyAuthScan) {
      state.db
        .prepare("INSERT INTO config_machine_state VALUES ('auth.sharedStore', ?, 1)")
        .run(JSON.stringify({ location: "legacy-main" }));
      main.db.exec(`
      CREATE TABLE auth_profile_state (state_key TEXT PRIMARY KEY, state_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO auth_profile_state VALUES ('primary', '{"version":1}', 1);
    `);
      expected.set(path.join(root, "agents", "pending", "agent", "openclaw-agent.sqlite"), 0);
    }
    main.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 64)
    INSERT INTO rig SELECT zeroblob(4096) FROM n`);
    stores.forEach((db) => db.close());
    const crash = `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(main.file)});
    db.exec("PRAGMA cache_size = 1; BEGIN; UPDATE rig SET b = randomblob(4096)");
    process.kill(process.pid, "SIGKILL");`;
    spawnSync(process.execPath, ["-e", crash]);
    let journalPath = `${main.file}-journal`;
    if (symlink) {
      const physicalFile = path.join(dirs.make("state-boundary-hot-target-"), "physical.sqlite");
      fs.renameSync(main.file, physicalFile);
      fs.renameSync(journalPath, `${physicalFile}-journal`);
      fs.symlinkSync(physicalFile, main.file);
      journalPath = `${physicalFile}-journal`;
    }
    const bytes = () => ({
      database: fs.readFileSync(main.file),
      journal: fs.readFileSync(journalPath),
    });
    const before = bytes();
    expect(before.journal.length).toBeGreaterThan(0);
    const prepare = vi.spyOn(sqliteSource, "prepareSqliteReadOnlyLocation");
    const inventory = await preflightStateUpgrade(
      { OPENCLAW_STATE_DIR: root },
      legacyAuthScan ? { agents: { entries: { main: {}, pending: {} } } } : {},
    );
    expect(prepare.mock.calls.filter(([file]) => file === main.file)).toHaveLength(
      legacyAuthScan ? 2 : 1,
    );
    expect(new Map(inventory.targets.map((target) => [target.path, target.version]))).toEqual(
      expected,
    );
    if (legacyAuthScan) {
      expect(inventory.legacySources).toBe(true);
    }
    expect(bytes()).toEqual(before);
  },
);

it("does not refuse an unrelated upgrade for a missing unconfigured retained registration", async () => {
  const root = dirs.make("state-boundary-missing-");
  const outside = dirs.make("state-boundary-missing-external-");
  const shared = path.join(root, "state", "openclaw.sqlite");
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  {
    using db = new DatabaseSync(shared);
    db.exec(OPENCLAW_STATE_SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION - 1}`);
    db.prepare("INSERT INTO agent_databases VALUES ('archive', ?, ?, 1, 0)").run(
      path.join(outside, "missing.sqlite"),
      OPENCLAW_AGENT_SCHEMA_VERSION,
    );
  }
  await preflightStateUpgrade({ OPENCLAW_STATE_DIR: root }, {});
});

it("refuses a missing database with unresolved journal data instead of bootstrapping over it", async () => {
  const root = dirs.make("state-boundary-orphan-");
  const file = path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}-journal`, "retained journal bytes");
  await expect(preflightStateUpgrade({ OPENCLAW_STATE_DIR: root }, {})).rejects.toThrow(
    /incomplete.*Preserve.*restore/is,
  );
  expect(fs.readFileSync(`${file}-journal`, "utf8")).toBe("retained journal bytes");
});

it.each(["direct", "artifact-preserving"] as const)(
  "refuses a non-SQLite store on %s inspection",
  async (read) => {
    const root = dirs.make("state-boundary-not-sqlite-");
    const shared = path.join(root, "state", "openclaw.sqlite");
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    for (const bytes of ["abc", "not a database ".repeat(100)]) {
      fs.writeFileSync(shared, bytes);
      const discover = () => discoverDatabases(root, {}, { OPENCLAW_STATE_DIR: root });
      await expect(
        read === "direct" ? discover() : withArtifactPreservingStateReads(discover),
      ).rejects.toThrow(`Cannot inspect database ${shared}. Run openclaw doctor`);
      expect(fs.readFileSync(shared, "utf8")).toBe(bytes);
    }
  },
);

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "keeps a live reader's lock on the state database while inventorying it",
  async () => {
    const root = dirs.make("state-boundary-live-reader-");
    const shared = path.join(root, "state", "openclaw.sqlite");
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    {
      using db = new DatabaseSync(shared);
      db.exec(`PRAGMA journal_mode = WAL; ${OPENCLAW_STATE_SCHEMA_SQL}`);
      db.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION}`);
    }
    using reader = new DatabaseSync(shared, { readOnly: true });
    reader.prepare("SELECT count(*) FROM sqlite_master").get();
    const held = [{ length: 510, pid: process.pid, start: 1073741826, type: "read" }];
    expect(readMainDatabasePosixLocks(shared)).toEqual(held);
    await discoverDatabases(root, {}, { OPENCLAW_STATE_DIR: root });
    expect(readMainDatabasePosixLocks(shared)).toEqual(held);
  },
);

it.each(["missing", "zero-byte", "uninitialized", "current-state"] as const)(
  "omits %s fresh catalogs from a schema-only upgrade inventory",
  async (layout) => {
    const root = dirs.make("state-boundary-fresh-");
    const shared = path.join(root, "state", "openclaw.sqlite");
    const agent = path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(agent), { recursive: true });
    {
      using database = new DatabaseSync(agent);
      database.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION - 1}`);
    }
    if (layout !== "missing") {
      fs.mkdirSync(path.dirname(shared), { recursive: true });
      if (layout === "zero-byte") {
        fs.writeFileSync(shared, "");
      } else {
        using database = new DatabaseSync(shared);
        database.exec(
          layout === "current-state"
            ? `${OPENCLAW_STATE_SCHEMA_SQL}; PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION}`
            : "CREATE TABLE unrelated (value TEXT)",
        );
      }
    }
    const { targets } = await discoverDatabases(
      root,
      { agents: { entries: { main: {}, pending: {} } } },
      { OPENCLAW_STATE_DIR: root },
    );
    expect(targets).toEqual([
      ...(layout === "current-state"
        ? [expect.objectContaining({ path: shared, version: OPENCLAW_STATE_SCHEMA_VERSION })]
        : []),
      expect.objectContaining({
        path: agent,
        version: OPENCLAW_AGENT_SCHEMA_VERSION - 1,
      }),
    ]);
    expect(
      fs.existsSync(path.join(root, "agents", "pending", "agent", "openclaw-agent.sqlite")),
    ).toBe(false);
  },
);

it("reserves fresh catalogs only for a legacy workspace owned by a stored sandbox session", async () => {
  const root = dirs.make("state-boundary-session-sandbox-");
  const agent = path.join(root, "agents", "keeper", "agent", "openclaw-agent.sqlite");
  fs.mkdirSync(path.dirname(agent), { recursive: true });
  {
    using db = new DatabaseSync(agent);
    seedLegacyAgentFixture(db);
  }
  const workspace = path.join(root, "workspace");
  const sandbox = {
    mode: "all",
    scope: "session",
    workspaceAccess: "none",
    workspaceRoot: path.join(root, "sandboxes"),
  } as const;
  const config = { agents: { entries: { keeper: { workspace, sandbox }, fresh: {} } } };
  const inventory = () => preflightStateUpgrade({ OPENCLAW_STATE_DIR: root }, config);
  const marker = (rawSessionKey: string) => {
    const { sandboxWorkspaceDir } = resolveSandboxWorkspaceLayoutPaths({
      cfg: sandbox,
      agentId: "keeper",
      rawSessionKey,
      workspaceDir: workspace,
    });
    fs.mkdirSync(sandboxWorkspaceDir, { recursive: true });
    fs.writeFileSync(
      path.join(sandboxWorkspaceDir, "openclaw-workspace-state.json"),
      '{"version":1}',
    );
  };
  const before = fs.readFileSync(agent);
  marker("agent:keeper:removed");
  expect((await inventory()).targets.map((target) => target.path)).toEqual([agent]);
  marker("agent:keeper:stable-upgrade");
  const fresh = path.join(root, "agents", "fresh", "agent", "openclaw-agent.sqlite");
  expect((await inventory()).targets).toContainEqual(
    expect.objectContaining({ path: fresh, version: 0 }),
  );
  expect(fs.existsSync(fresh)).toBe(false);
  expect(fs.readFileSync(agent)).toEqual(before);
});

it.each([
  "auth-json",
  "auth-rows-19",
  "auth-rows-24",
  "auth-rows-27",
  "session-index",
  "indexless-transcript",
  "filesystem",
])("retains prospective fresh catalogs when a %s source exists", async (source) => {
  const root = dirs.make("state-boundary-legacy-source-");
  const agentDir = path.join(root, "agents", "main", "agent");
  const sessionsDir = path.join(root, "agents", "main", "sessions");
  fs.mkdirSync(agentDir, { recursive: true });
  if (source.startsWith("auth-rows-")) {
    using database = new DatabaseSync(path.join(agentDir, "openclaw-agent.sqlite"));
    database.exec(`
      PRAGMA user_version = ${Number(source.slice("auth-rows-".length))};
      CREATE TABLE auth_profile_store (
        store_key TEXT PRIMARY KEY,
        store_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO auth_profile_store VALUES (
        'primary',
        '{"version":1,"profiles":{"synthetic":{"type":"api_key","provider":"openai","key":"synthetic"}}}',
        1
      );
    `);
  } else if (source === "auth-json") {
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), '{"version":1,"profiles":{}}');
  } else if (source === "filesystem") {
    fs.writeFileSync(path.join(root, "node.json"), '{"version":1,"nodeId":"synthetic"}');
  } else {
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, source === "session-index" ? "sessions.json" : "orphan.jsonl"),
      source === "session-index" ? "{}" : '{"type":"session","id":"synthetic"}\n',
    );
  }
  const { targets } = await discoverDatabases(
    root,
    { agents: { entries: { main: {}, pending: {} } } },
    { OPENCLAW_STATE_DIR: root },
  );
  expect(targets).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "state",
        path: path.join(root, "state", "openclaw.sqlite"),
        version: 0,
      }),
      expect.objectContaining({
        kind: "agent",
        path: path.join(root, "agents", "pending", "agent", "openclaw-agent.sqlite"),
        version: 0,
      }),
    ]),
  );
  expect(fs.existsSync(path.join(root, "state", "openclaw.sqlite"))).toBe(false);
});

it.each(["legacy-main", "state-db"])(
  "uses %s auth ownership rather than agent-file presence for fresh catalogs",
  async (location) => {
    const root = dirs.make("state-boundary-auth-owner-");
    const shared = path.join(root, "state", "openclaw.sqlite");
    const agent = path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(shared), { recursive: true });
    fs.mkdirSync(path.dirname(agent), { recursive: true });
    {
      using database = new DatabaseSync(shared);
      database.exec(OPENCLAW_STATE_SCHEMA_SQL);
      database.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION}`);
      database
        .prepare("INSERT INTO config_machine_state VALUES ('auth.sharedStore', ?, 1)")
        .run(JSON.stringify({ location }));
    }
    {
      using database = new DatabaseSync(agent);
      database.exec(`
        PRAGMA user_version = 27;
        CREATE TABLE auth_profile_state (
          state_key TEXT PRIMARY KEY,
          state_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO auth_profile_state VALUES ('primary', '{"version":1}', 1);
      `);
    }
    const { targets } = await discoverDatabases(
      root,
      { agents: { entries: { main: {}, pending: {} } } },
      { OPENCLAW_STATE_DIR: root },
    );
    expect(targets.some((target) => target.version === 0)).toBe(location === "legacy-main");
  },
);

it("inventories a state database reached through a file symlink under its locator", async () => {
  const root = dirs.make("state-boundary-db-symlink-");
  const targetDir = dirs.make("state-boundary-db-symlink-target-");
  const realDb = path.join(targetDir, "real-openclaw.sqlite");
  {
    using database = new DatabaseSync(realDb);
    database.exec(OPENCLAW_STATE_SCHEMA_SQL);
    database.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION}`);
  }
  const shared = path.join(root, "state", "openclaw.sqlite");
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  fs.symlinkSync(realDb, shared);

  const { targets } = await withArtifactPreservingStateReads(() =>
    discoverDatabases(root, {}, { OPENCLAW_STATE_DIR: root }),
  );
  expect(targets).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "state",
        path: shared,
        version: OPENCLAW_STATE_SCHEMA_VERSION,
      }),
    ]),
  );
});

function seedAgentStore(file: string, malformed = false) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  {
    using db = new DatabaseSync(file);
    db.exec(`CREATE TABLE rows (v); PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION}`);
  }
  if (malformed) {
    const fd = fs.openSync(file, "r+");
    fs.writeSync(fd, Buffer.alloc(400, 0xff), 0, 400, 100);
    fs.closeSync(fd);
  }
  return file;
}

it("keeps update discovery strict for a malformed agent store with its recover command", async () => {
  const root = dirs.make("state-boundary-malformed-");
  const env = { OPENCLAW_STATE_DIR: root };
  const file = seedAgentStore(
    path.join(root, "agents", "beta", "agent", "openclaw-agent.sqlite"),
    true,
  );
  const config = { agents: { entries: { main: {}, beta: {} } } };
  await expect(discoverDatabases(root, config, env)).rejects.toThrow(
    `Cannot inspect database ${file}. Stop the Gateway, back up this database and its SQLite sidecars, then run "openclaw doctor --session-sqlite recover --session-sqlite-agent beta"`,
  );
  expect(listAgentDatabaseAdmissionRefusals({ env })).toEqual([]);
});

it("never files a corrupt dot directory under a real agent", async () => {
  const root = dirs.make("state-boundary-dot-");
  const env = { OPENCLAW_STATE_DIR: root };
  const healthy = seedAgentStore(
    path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite"),
  );
  const dot = seedAgentStore(
    path.join(root, "agents", ".main", "agent", "openclaw-agent.sqlite"),
    true,
  );
  const config = { agents: { entries: { main: {} } } };
  const { targets } = await discoverDatabases(root, config, env, { skipCorruptAgentStores: true });
  expect(targets.map((target) => target.path)).toContain(healthy);
  expect(listAgentDatabaseAdmissionRefusals({ env })).toEqual([]);
  await expect(discoverDatabases(root, config, env)).rejects.toThrow(
    `Cannot inspect database ${dot}. Run openclaw doctor with the current version before retrying the update.`,
  );
});

it("files a corrupt store under the agent configured to use it", async () => {
  const root = dirs.make("state-boundary-archive-");
  const env = { OPENCLAW_STATE_DIR: root };
  const agentDir = path.join(root, "agents", "archive", "agent");
  seedAgentStore(path.join(agentDir, "openclaw-agent.sqlite"), true);
  const config = { agents: { entries: { main: { agentDir } } } };
  await discoverDatabases(root, config, env, { skipCorruptAgentStores: true });
  expect(listAgentDatabaseAdmissionRefusals({ env })).toEqual([
    expect.objectContaining({
      agentId: "main",
      repairHint: expect.stringContaining("--session-sqlite-agent main"),
    }),
  ]);
});

it("files a corrupt store reached through a symlinked agentDir under its configured agent", async () => {
  const root = dirs.make("state-boundary-symlink-");
  const env = { OPENCLAW_STATE_DIR: root };
  const archive = path.join(root, "agents", "archive", "agent");
  const file = seedAgentStore(path.join(archive, "openclaw-agent.sqlite"), true);
  const agentDir = path.join(root, "links", "main-agent");
  fs.mkdirSync(path.dirname(agentDir), { recursive: true });
  fs.symlinkSync(archive, agentDir, "dir");
  const config = { agents: { entries: { main: { agentDir } } } };
  await expect(discoverDatabases(root, config, env)).rejects.toThrow(
    `Cannot inspect database ${file}. Stop the Gateway, back up this database and its SQLite sidecars, then run "openclaw doctor --session-sqlite recover --session-sqlite-agent main"`,
  );
});

it("does not let a corrupt old default store refuse an agent that moved", async () => {
  const root = dirs.make("state-boundary-moved-");
  const env = { OPENCLAW_STATE_DIR: root };
  const custom = path.join(dirs.make("state-boundary-moved-custom-"), "agents");
  const agentDir = path.join(custom, "main", "agent");
  const current = seedAgentStore(path.join(agentDir, "openclaw-agent.sqlite"));
  seedAgentStore(path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite"), true);
  const config = {
    session: { store: path.join(custom, "{agentId}", "sessions", "sessions.json") },
    agents: { entries: { main: { agentDir } } },
  };
  const { targets } = await discoverDatabases(root, config, env, { skipCorruptAgentStores: true });
  expect(targets.map((target) => target.path)).toContain(current);
  expect(listAgentDatabaseAdmissionRefusals({ env })).toEqual([]);
});
