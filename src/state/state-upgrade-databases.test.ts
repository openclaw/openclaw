import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { noteCommittedSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../agents/sandbox/shared.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { readMainDatabasePosixLocks } from "../infra/sqlite-posix-locks.test-support.js";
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

it("upgrades an older agent store in another folder for the agent it belongs to", async () => {
  const root = dirs.make("state-boundary-owner-");
  const files = ["former", "unnamed"].map((folder) => {
    const file = path.join(root, "agents", folder, "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    using db = new DatabaseSync(file);
    if (folder === "former") {
      seedLegacyAgentFixture(db, "scribe");
    } else {
      db.exec("PRAGMA user_version = 1");
    }
    return file;
  });
  const { targets } = await discoverDatabases(root, {}, { OPENCLAW_STATE_DIR: root });
  expect(new Map(targets.map((target) => [target.path, target.agentId]))).toEqual(
    new Map([
      [files[0], "scribe"],
      [files[1], "unnamed"],
    ]),
  );
});

type FolderConfig = (folder: string, root: string) => OpenClawConfig;
const agents = (entries: NonNullable<OpenClawConfig["agents"]>["entries"]): OpenClawConfig => ({
  agents: { entries },
});

it.each<{ used: string; stored: string; config: FolderConfig; refused?: string; error?: string }>([
  { used: "by nobody", stored: "scribe", config: () => agents({ main: {} }) },
  { used: "by the agent of that name", stored: "former", config: () => agents({ former: {} }) },
  {
    used: "by its owner",
    stored: "scribe",
    config: (folder) => agents({ main: {}, scribe: { agentDir: folder } }),
  },
  {
    used: "by its owner through a link",
    stored: "scribe",
    config: (folder, root) => {
      const link = path.join(root, "linked");
      fs.symlinkSync(folder, link, "junction");
      return agents({ main: {}, scribe: { agentDir: link } });
    },
    error: "Replace symlinked or separately mounted directories",
  },
  {
    used: "by another agent of that name",
    stored: "scribe",
    config: () => agents({ former: {} }),
    refused: "former",
  },
  {
    used: "by another agent",
    stored: "scribe",
    config: (folder) => agents({ main: {}, writer: { agentDir: folder } }),
    refused: "writer",
  },
  {
    used: "by two other agents",
    stored: "scribe",
    config: (folder) => agents({ former: {}, writer: { agentDir: folder } }),
    refused: "former",
  },
  {
    used: "by its owner and another agent",
    stored: "former",
    config: (folder) => agents({ former: {}, writer: { agentDir: folder } }),
    refused: "writer",
  },
  {
    used: "through session.store",
    stored: "scribe",
    config: (folder) => ({
      ...agents({ main: {} }),
      session: { store: path.resolve(folder, "../sessions/sessions.json") },
    }),
    refused: "former",
  },
])(
  "handles an older $stored store in a folder that is used $used",
  async ({ stored, config, refused, error }) => {
    const root = fs.realpathSync.native(dirs.make("state-boundary-folder-owner-"));
    const file = path.join(root, "agents", "former", "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    {
      using db = new DatabaseSync(file);
      seedLegacyAgentFixture(db, stored);
    }
    const bytes = fs.readFileSync(file);
    const env = { OPENCLAW_STATE_DIR: root };
    const cfg = config(path.dirname(file), root);

    const { targets } = await discoverDatabases(root, cfg, env);
    expect(targets.find((target) => target.path === file)?.agentId).toBe(refused ?? stored);
    const failure = refused ? `belongs to agent ${stored}; requested agent ${refused}` : error;
    const preflight = preflightStateUpgrade(env, cfg);
    if (failure) {
      await expect(preflight).rejects.toThrow(failure);
    } else {
      await preflight;
    }
    expect(fs.readFileSync(file)).toEqual(bytes);
  },
);

it.each<{ used: string; others: string[]; refused?: string }>([
  { used: "only by its owner", others: [] },
  { used: "beside another agent", others: ["main"] },
  { used: "and another agent uses its folder", others: ["writer"], refused: "writer" },
])(
  "checks a registered older store that session.store names directly, $used",
  async ({ others, refused }) => {
    const root = fs.realpathSync.native(dirs.make("state-boundary-direct-store-"));
    const shared = path.join(root, "state", "openclaw.sqlite");
    const file = path.join(root, "profiles/agents/archive/agent/openclaw-agent.sqlite");
    for (const pathname of [shared, file]) {
      fs.mkdirSync(path.dirname(pathname), { recursive: true });
    }
    {
      using db = new DatabaseSync(file);
      seedLegacyAgentFixture(db, "scribe");
    }
    {
      using db = new DatabaseSync(shared);
      db.exec(OPENCLAW_STATE_SCHEMA_SQL);
      db.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION}`);
      db.prepare(
        "INSERT INTO agent_databases (agent_id, path, schema_version, last_seen_at) VALUES ('scribe', ?, 1, 1)",
      ).run(file);
    }
    const bytes = fs.readFileSync(file);
    const entries = Object.fromEntries([
      ["scribe", {}],
      ...others.map((id) => [id, id === "writer" ? { agentDir: path.dirname(file) } : {}]),
    ]);

    const { targets } = await discoverDatabases(
      root,
      { agents: { entries }, session: { store: file } },
      { OPENCLAW_STATE_DIR: root },
    );

    const target = targets.find(({ path: pathname }) => pathname === file);
    expect(target?.agentId).toBe(refused ?? "scribe");
    if (refused) {
      expect(target?.ownershipRefusal).toContain(`requested agent ${refused}`);
    } else {
      expect(target?.ownershipRefusal).toBeUndefined();
    }
    expect(fs.readFileSync(file)).toEqual(bytes);
  },
);

it.each<{
  folder: string;
  stored: string;
  registered: string[];
  used?: boolean;
  refused?: string;
}>([
  { folder: "agents/former", stored: "scribe", registered: [] },
  { folder: "agents/former", stored: "scribe", registered: ["scribe"] },
  { folder: "agents/former", stored: "scribe", registered: ["former"], refused: "former" },
  {
    folder: "agents/former",
    stored: "scribe",
    registered: ["scribe", "former"],
    refused: "former",
  },
  {
    folder: "agents/former",
    stored: "scribe",
    registered: ["former"],
    used: true,
    refused: "former",
  },
  { folder: "agents/former", stored: "scribe", registered: ["scribe"], used: true },
  { folder: "agents/former", stored: "former", registered: ["scribe"], refused: "scribe" },
  {
    folder: "agents/former",
    stored: "former",
    registered: ["former", "scribe"],
    refused: "scribe",
  },
  { folder: "agents/former", stored: "former", registered: ["scribe"], used: true },
  { folder: "archive", stored: "scribe", registered: ["scribe"] },
  { folder: "archive", stored: "scribe", registered: ["former"], refused: "former" },
  { folder: "archive", stored: "scribe", registered: ["scribe", "former"], refused: "former" },
])(
  "compares an older $stored store in $folder with registry owners $registered (configured: $used)",
  async ({ folder, stored, registered, used, refused }) => {
    const root = fs.realpathSync.native(dirs.make("state-boundary-registry-owner-"));
    const shared = path.join(root, "state", "openclaw.sqlite");
    const file = path.join(root, folder, "agent", "openclaw-agent.sqlite");
    for (const pathname of [shared, file]) {
      fs.mkdirSync(path.dirname(pathname), { recursive: true });
    }
    {
      using db = new DatabaseSync(file);
      seedLegacyAgentFixture(db, stored);
    }
    {
      using db = new DatabaseSync(shared);
      db.exec(OPENCLAW_STATE_SCHEMA_SQL);
      db.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION}`);
      const insert = db.prepare(
        "INSERT INTO agent_databases (agent_id, path, schema_version, last_seen_at) VALUES (?, ?, 1, 1)",
      );
      for (const agentId of registered) {
        insert.run(agentId, file);
      }
    }
    const bytes = fs.readFileSync(file);

    const { targets } = await discoverDatabases(
      root,
      agents({ main: {}, ...(used ? { [stored]: { agentDir: path.dirname(file) } } : {}) }),
      { OPENCLAW_STATE_DIR: root },
    );

    const target = targets.find(({ path: pathname }) => pathname === file);
    expect(target?.agentId).toBe(refused ?? stored);
    expect(target?.ownershipRefusal !== undefined).toBe(refused !== undefined);
    expect(fs.readFileSync(file)).toEqual(bytes);
  },
);

it("leaves a deleted agent's kept store alone in another folder", async () => {
  const root = dirs.make("state-boundary-deleted-owner-");
  const shared = path.join(root, "state", "openclaw.sqlite");
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  {
    using db = new DatabaseSync(shared);
    db.exec(OPENCLAW_STATE_SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION}`);
    db.prepare(
      `INSERT INTO agent_deletion_journal
       (agent_id, agent_dir, workspace_dir, sessions_dir, created_at, cleanup_completed, delete_files)
       VALUES ('scribe', '', '', '', 1, 1, 0)`,
    ).run();
  }
  const [writer] = [
    ["writer", "writer"],
    ["former", "scribe"],
  ].map(([folder, owner]) => {
    const file = path.join(root, "agents", folder!, "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    using db = new DatabaseSync(file);
    seedLegacyAgentFixture(db, owner!);
    return file;
  });

  const { targets } = await discoverDatabases(
    root,
    { agents: { entries: { writer: {} } } },
    { OPENCLAW_STATE_DIR: root },
  );

  expect(targets.filter(({ kind }) => kind === "agent")).toEqual([
    expect.objectContaining({ path: writer, agentId: "writer" }),
  ]);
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
