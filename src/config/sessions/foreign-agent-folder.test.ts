import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveAgentSessionDirsFromAgentsDirSync } from "../../agents/session-dirs.js";
import { repairLegacySessionEntryStates } from "../../commands/doctor-session-delivery-state.js";
import { listOrphanAgentDirs } from "../../commands/doctor-state-integrity.orphan-dirs.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import {
  readMainDatabasePosixLocks,
  readSqliteShmPosixLocks,
} from "../../infra/sqlite-posix-locks.test-support.js";
import * as snapshots from "../../infra/sqlite-snapshot-source.js";
import { readAgentDatabaseAdmissionRefusal } from "../../state/agent-database-admission.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { discoverDatabases } from "../../state/state-upgrade-databases.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { explainMovedFolder, restoreMovedFolder } from "./foreign-agent-folder.js";
import { replaceSessionEntry } from "./session-accessor.sqlite-entry.js";
import { runSessionStartupMigration } from "./startup-migration-runtime.js";
import { resolveAllAgentSessionStoreTargetsAsync } from "./targets-runtime.js";

const note = vi.hoisted(() => vi.fn());
vi.mock("../../../packages/terminal-core/src/note.js", async (original) => ({
  ...(await original<typeof import("../../../packages/terminal-core/src/note.js")>()),
  note,
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  note.mockClear();
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});

async function createDatabases(databases: Record<string, string>) {
  const stateDir = fs.realpathSync.native(tempDirs.make("openclaw-foreign-folder-"));
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
    OPENCLAW_PROFILE: undefined,
  };
  const agentsDir = path.join(stateDir, "agents");
  const paths = Object.entries(databases).map(([folder, agentId]) => {
    const pathname = path.join(agentsDir, folder, "agent", "openclaw-agent.sqlite");
    openOpenClawAgentDatabase({ agentId, env, path: pathname });
    return pathname;
  });
  await closeOpenClawAgentDatabasesAsync(stateDir);
  return { env, stateDir, agentsDir, database: paths[0]! };
}

function addRow(database: string, sql = "CREATE TABLE later (id); INSERT INTO later VALUES (1)") {
  const db = openNodeSqliteDatabase(database);
  db.exec(sql);
  db.close();
}

async function refuse(cfg: OpenClawConfig, fixture: Awaited<ReturnType<typeof createDatabases>>) {
  const { env, database } = fixture;
  const before = fs.readFileSync(database);
  const log = { info: vi.fn(), warn: vi.fn() };
  const gateway = await runSessionStartupMigration({ cfg, env, log }).then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  await expect(repairLegacySessionEntryStates({ apply: true, cfg, env })).rejects.toThrow(
    "Doctor stopped",
  );
  expect(gateway).toBeDefined();
  expect(fs.readFileSync(database)).toEqual(before);
  return { gateway, doctor: note.mock.calls.map(([text]) => text) };
}

it.each<{ layout: string; databases: Record<string, string>; agents: string[] }>([
  { layout: "the owner has no folder", databases: { former: "scribe" }, agents: ["scribe"] },
  { layout: "the owner was removed", databases: { former: "scribe" }, agents: [] },
  {
    layout: "the owner has its own database",
    databases: { former: "scribe", scribe: "scribe" },
    agents: ["scribe"],
  },
])("names the folder and its owner when $layout", async ({ databases, agents }) => {
  const fixture = await createDatabases(databases);
  addRow(fixture.database);
  const entries = Object.fromEntries(["main", ...agents].map((id) => [id, {}]));
  const { gateway, doctor } = await refuse({ agents: { entries } }, fixture);
  expect(gateway).toBe(
    [
      `Agent folder "${path.join(fixture.agentsDir, "former")}" holds the chat database of agent "scribe", but OpenClaw looks for it in "${path.join(fixture.agentsDir, "scribe")}". OpenClaw did not open it, so that nothing is lost.`,
      "Do not move the folder away and run OpenClaw without it: worktrees and remote machines of these chats can then be removed",
    ].join("\n"),
  );
  expect(doctor).toEqual([gateway]);
});

it("names the default folder when the owner has a custom agentDir", async () => {
  const fixture = await createDatabases({ former: "scribe" });
  const agentDir = path.join(fixture.agentsDir, "archive", "agent");
  const cfg: OpenClawConfig = { agents: { entries: { main: {}, scribe: { agentDir } } } };
  const { gateway } = await refuse(cfg, fixture);
  expect(gateway).toContain(`looks for it in "${path.join(fixture.agentsDir, "scribe")}"`);
});

it("keeps the old message with a custom session store", async () => {
  const fixture = await createDatabases({ former: "scribe" });
  const store = path.join(fixture.stateDir, "stores", "{agentId}", "sessions.json");
  const cfg: OpenClawConfig = {
    agents: { entries: { main: {}, scribe: {} } },
    session: { store },
  };
  const { gateway, doctor } = await refuse(cfg, fixture);
  expect(gateway).toContain("belongs to agent scribe; requested agent former");
  expect(doctor).toEqual([]);
});

it("does not blame the folder when Doctor opens it for its owner", async () => {
  const { env, stateDir, database } = await createDatabases({ "../retained": "scribe" });
  await replaceSessionEntry(
    { agentId: "scribe", env, sessionKey: "agent:scribe:old", storePath: database },
    { sessionId: "old", updatedAt: 1 },
  );
  openOpenClawAgentDatabase({ agentId: "scribe", env, path: database }).db.exec(
    "UPDATE session_nodes SET entry_json = json_set(entry_json, '$.room', 'lobby')",
  );
  await closeOpenClawAgentDatabasesAsync(stateDir);
  const targets = [{ agentId: "scribe", sqlitePath: database, storePath: database }];
  await expect(
    repairLegacySessionEntryStates({ apply: true, cfg: {}, env, targets }),
  ).rejects.toThrow('Session field "room"');
  expect(note).not.toHaveBeenCalled();
});

it("does not call the folder misplaced when agentDir names it", async () => {
  const { env, database } = await createDatabases({ former: "scribe" });
  const agentDir = path.dirname(database);
  const cfg: OpenClawConfig = { agents: { entries: { main: {}, scribe: { agentDir } } } };
  const log = { info: vi.fn(), warn: vi.fn() };
  await runSessionStartupMigration({ cfg, env, log });
  await expect(repairLegacySessionEntryStates({ apply: true, cfg, env })).rejects.toThrow(
    "Doctor stopped",
  );
  expect(note).not.toHaveBeenCalled();
});

it("does not describe a separate backup as the live agent folder", async () => {
  const { env, database } = await createDatabases({ "../backup/agents/former": "scribe" });
  expect(
    await explainMovedFolder({}, { agentId: "former", env, storePath: database }),
  ).toBeUndefined();
});

function writeConfig(stateDir: string, cfg: OpenClawConfig) {
  fs.writeFileSync(
    path.join(stateDir, "openclaw.json"),
    JSON.stringify({ ...cfg, agents: { ownership: "explicit", ...cfg.agents } }),
  );
}

it("moves a renamed agent folder back once and keeps its chat", async () => {
  const { env, stateDir, agentsDir, database } = await createDatabases({ scribe: "scribe" });
  await replaceSessionEntry(
    { agentId: "scribe", env, sessionKey: "agent:scribe:old", storePath: database },
    { sessionId: "old", updatedAt: 1 },
  );
  await closeOpenClawAgentDatabasesAsync(stateDir);
  fs.renameSync(path.join(agentsDir, "scribe"), path.join(agentsDir, "former"));
  writeConfig(stateDir, { agents: { entries: { main: {}, scribe: {} } } });
  const log = vi.fn();
  expect(await restoreMovedFolder(env, log)).toBe(true);
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Moved agent folder"));
  expect(fs.existsSync(path.join(agentsDir, "former"))).toBe(false);
  const { db } = openOpenClawAgentDatabase({ agentId: "scribe", env });
  expect(db.prepare("SELECT session_key FROM session_nodes").all()).toEqual([
    { session_key: "agent:scribe:old" },
  ]);
  await closeOpenClawAgentDatabasesAsync(stateDir);
  expect(await restoreMovedFolder(env, log)).toBe(false);
});

it.each<{
  reason: string;
  databases?: Record<string, string>;
  cfg?: (agentsDir: string) => OpenClawConfig;
  prepare?: (agentsDir: string) => void;
}>([
  {
    reason: "the normal folder already exists",
    prepare: (dir) => fs.mkdirSync(path.join(dir, "scribe")),
  },
  { reason: "two folders match", databases: { former: "scribe", older: "scribe" } },
  { reason: "the agent is not configured", cfg: () => ({ agents: { entries: { main: {} } } }) },
  {
    reason: "the folder name is a configured agent",
    cfg: () => ({ agents: { entries: { main: {}, scribe: {}, former: {} } } }),
  },
  {
    reason: "the agent has its own agentDir",
    cfg: (dir) => ({
      agents: { entries: { main: {}, scribe: { agentDir: path.join(dir, "archive", "agent") } } },
    }),
  },
  {
    reason: "the config names the folder",
    cfg: (dir) => ({
      agents: { entries: { main: {}, scribe: { workspace: path.join(dir, "former", "work") } } },
    }),
  },
  {
    reason: "a workspace reaches into it through a link",
    prepare: (dir) => {
      fs.mkdirSync(path.join(dir, "former", "work"));
      fs.symlinkSync(path.join(dir, "former", "work"), path.join(dir, "..", "current"));
    },
    cfg: (dir) => ({
      agents: { entries: { main: {}, scribe: { workspace: path.join(dir, "..", "current") } } },
    }),
  },
  {
    reason: "a custom session store is set",
    cfg: (dir) => ({
      agents: { entries: { main: {}, scribe: {} } },
      session: { store: path.join(dir, "{agentId}", "sessions.json") },
    }),
  },
  {
    reason: "the folder is a link",
    prepare: (dir) => {
      fs.renameSync(path.join(dir, "former"), path.join(dir, "..", "elsewhere"));
      fs.symlinkSync(path.join(dir, "..", "elsewhere"), path.join(dir, "former"));
    },
  },
])("leaves the folder alone when $reason", async ({ databases, cfg, prepare }) => {
  const { env, stateDir, agentsDir, database } = await createDatabases(
    databases ?? { former: "scribe" },
  );
  prepare?.(agentsDir);
  const folders = fs.readdirSync(agentsDir);
  const before = fs.readFileSync(database);
  writeConfig(stateDir, cfg?.(agentsDir) ?? { agents: { entries: { main: {}, scribe: {} } } });
  expect(await restoreMovedFolder(env, vi.fn())).toBe(false);
  expect(fs.readdirSync(agentsDir)).toEqual(folders);
  expect(fs.readFileSync(database)).toEqual(before);
});

it("leaves the folder alone while a process has its database open", async () => {
  const { env, stateDir, agentsDir, database } = await createDatabases({ former: "scribe" });
  openOpenClawAgentDatabase({ agentId: "scribe", env, path: database });
  writeConfig(stateDir, { agents: { entries: { main: {}, scribe: {} } } });
  expect(await restoreMovedFolder(env, vi.fn())).toBe(false);
  expect(fs.existsSync(path.join(agentsDir, "former"))).toBe(true);
});

function listFolders(stateDir: string) {
  const dirs = resolveAgentSessionDirsFromAgentsDirSync(path.join(stateDir, "agents"));
  return dirs.map((dir) => path.basename(path.dirname(dir)));
}

it("does not list an unused folder that belongs to an agent with its own database", async () => {
  const { env, stateDir, agentsDir } = await createDatabases({ ext: "ext", formerext: "ext" });
  expect(listFolders(stateDir)).toEqual(["ext"]);
  const cfg: OpenClawConfig = { agents: { entries: { main: {}, ext: {} } } };
  const targets = await resolveAllAgentSessionStoreTargetsAsync(cfg, { env });
  expect(targets.map((target) => target.agentId)).not.toContain("formerext");
  await runSessionStartupMigration({ cfg, env, log: { info: vi.fn(), warn: vi.fn() } });
  await repairLegacySessionEntryStates({ apply: true, cfg, env });
  expect(note).not.toHaveBeenCalled();
  fs.rmSync(path.join(agentsDir, "ext"), { recursive: true });
  expect(listFolders(stateDir)).toEqual(["formerext"]);
});

it("keeps listing the folder while a rollback journal is left next to its database", async () => {
  const { stateDir, database } = await createDatabases({ formerext: "ext", ext: "ext" });
  expect(listFolders(stateDir)).toEqual(["ext"]);
  fs.writeFileSync(`${database}-journal`, "unfinished");
  expect(listFolders(stateDir)).toEqual(["ext", "formerext"]);
});

it.each([
  { state: "open", copies: 0 },
  { state: "left behind by a crash", copies: 0 },
  { state: "left behind without its -shm file", copies: 1 },
])(
  "skips the folder and starts when the last chat was deleted only in the log, database $state",
  async ({ state, copies }) => {
    const { env, stateDir, database } = await createDatabases({ formerext: "ext", ext: "ext" });
    const cfg: OpenClawConfig = { agents: { entries: { main: {}, ext: {} } } };
    writeConfig(stateDir, cfg);
    addRow(database);
    const writer = openNodeSqliteDatabase(database);
    writer.exec("PRAGMA wal_autocheckpoint = 0; DELETE FROM later");
    if (state !== "open") {
      const files = ["", "-wal", ...(copies ? [] : ["-shm"])].map(
        (suffix) => [database + suffix, fs.readFileSync(database + suffix)] as const,
      );
      writer.close();
      fs.rmSync(`${database}-shm`, { force: true });
      files.forEach(([file, content]) => fs.writeFileSync(file, content));
    }
    const readState = () =>
      fs
        .readdirSync(path.dirname(database))
        .map((name) => [
          name,
          state === "open" || fs.readFileSync(path.join(path.dirname(database), name), "hex"),
        ]);
    const readLocks = () =>
      process.platform === "win32"
        ? []
        : [...readMainDatabasePosixLocks(database), ...readSqliteShmPosixLocks(database + "-shm")];
    const locks = state === "open" ? readLocks() : [];
    const before = readState();
    const copy = vi.spyOn(snapshots, "openSqliteReadOnlyDatabase");
    try {
      expect(listFolders(stateDir)).toEqual(["ext"]);
      expect(copy).toHaveBeenCalledTimes(copies);
    } finally {
      copy.mockRestore();
    }
    if (state === "open") {
      expect(readLocks()).toEqual(locks);
      expect(process.platform === "win32" || locks.length > 0).toBe(true);
    }
    expect(readState()).toEqual(before);
    await runSessionStartupMigration({ cfg, env, log: { info: vi.fn(), warn: vi.fn() } });
    if (state === "open") {
      writer.close();
    }
  },
);

it("creates no files next to the databases while it checks the folders", async () => {
  const { stateDir, agentsDir } = await createDatabases({ ext: "ext", formerext: "ext" });
  const files = () =>
    ["ext", "formerext"].map((id) => fs.readdirSync(path.join(agentsDir, id, "agent")));
  const before = files();
  expect(listFolders(stateDir)).toEqual(["ext"]);
  expect(files()).toEqual(before);
});

it.each([
  { layout: "a file", linked: false },
  { layout: "a link", linked: true },
])("keeps listing the folder when its chat is only in the log of $layout", async ({ linked }) => {
  const { stateDir, database } = await createDatabases({ formerext: "ext", ext: "ext" });
  const folder = linked ? path.join(stateDir, "elsewhere") : path.dirname(database);
  if (linked) {
    fs.mkdirSync(folder);
    fs.renameSync(database, path.join(folder, "openclaw-agent.sqlite"));
    fs.symlinkSync(path.join(folder, "openclaw-agent.sqlite"), database);
    expect(listFolders(stateDir)).toEqual(["ext"]);
  }
  using writer = openNodeSqliteDatabase(path.join(folder, "openclaw-agent.sqlite"));
  writer.exec(
    "PRAGMA wal_autocheckpoint = 0; CREATE TABLE later (id); INSERT INTO later VALUES (1)",
  );
  const before = fs.readdirSync(folder);
  expect(before).toContain("openclaw-agent.sqlite-wal");
  expect(listFolders(stateDir)).toEqual(["ext", "formerext"]);
  expect(fs.readdirSync(folder)).toEqual(before);
});

it("keeps listing the folder when it holds a chat", async () => {
  const { env, stateDir, agentsDir, database } = await createDatabases({ ext: "ext" });
  await replaceSessionEntry(
    { agentId: "ext", env, sessionKey: "agent:ext:old", storePath: database },
    { sessionId: "old", updatedAt: 1 },
  );
  await closeOpenClawAgentDatabasesAsync(stateDir);
  fs.renameSync(path.join(agentsDir, "ext"), path.join(agentsDir, "formerext"));
  openOpenClawAgentDatabase({ agentId: "ext", env });
  await closeOpenClawAgentDatabasesAsync(stateDir);
  expect(listFolders(stateDir)).toEqual(["ext", "formerext"]);
});

it.each([
  ["memory", "INSERT INTO memory_index_meta VALUES ('provider', '{}')"],
  ["data this version does not know", undefined],
])("keeps listing the folder when it holds %s", async (_what, sql) => {
  const { stateDir, database } = await createDatabases({ formerext: "ext", ext: "ext" });
  addRow(database, sql);
  expect(listFolders(stateDir)).toEqual(["ext", "formerext"]);
});

it.each([
  ["old session files", "sessions"],
  ["Codex session files", "agent/codex-home/sessions"],
])("keeps listing the folder when it holds %s", async (_what, dir) => {
  const { stateDir, agentsDir } = await createDatabases({ formerext: "ext", ext: "ext" });
  fs.mkdirSync(path.join(agentsDir, "formerext", dir), { recursive: true });
  fs.writeFileSync(path.join(agentsDir, "formerext", dir, "old.jsonl"), "{}\n");
  expect(listFolders(stateDir)).toEqual(["ext", "formerext"]);
});

it("skips the folder although it holds logins and model settings", async () => {
  const { env, stateDir, agentsDir, database } = await createDatabases({
    formerext: "ext",
    ext: "ext",
  });
  addRow(database, "INSERT INTO auth_profile_store VALUES ('primary', '{}', 1)");
  fs.writeFileSync(path.join(agentsDir, "formerext", "agent", "models.json"), "{}");
  expect(listFolders(stateDir)).toEqual(["ext"]);
  const cfg: OpenClawConfig = { agents: { entries: { main: {}, ext: {} } } };
  vi.stubEnv("OPENCLAW_STATE_DIR", env.OPENCLAW_STATE_DIR);
  expect(listOrphanAgentDirs(cfg, stateDir)).toEqual([]);
  vi.unstubAllEnvs();
});

it("upgrades an unused folder under its registered owner", async () => {
  const { env, stateDir, database } = await createDatabases({ formerext: "ext", ext: "ext" });
  const cfg: OpenClawConfig = { agents: { entries: { main: {}, ext: {} } } };
  const { targets } = await discoverDatabases(stateDir, cfg, env);
  expect(targets.find((target) => target.path === database)?.agentId).toBe("ext");
});

it("holds an unreadable second folder back under its own name", async () => {
  const { env, stateDir, database } = await createDatabases({ formerext: "ext", ext: "ext" });
  fs.writeFileSync(database, "not a database".repeat(100));
  const cfg: OpenClawConfig = { agents: { entries: { main: {}, ext: {} } } };
  await discoverDatabases(stateDir, cfg, env, { skipCorruptAgentStores: true });
  expect(readAgentDatabaseAdmissionRefusal("formerext", { env })?.paths).toEqual([database]);
  expect(readAgentDatabaseAdmissionRefusal("ext", { env })).toBeUndefined();
});

it("upgrades a new agent whose folder was once registered to another agent", async () => {
  const { env, stateDir, agentsDir } = await createDatabases({ formerext: "ext", ext: "ext" });
  fs.rmSync(path.join(agentsDir, "formerext"), { recursive: true });
  const { path: database } = openOpenClawAgentDatabase({ agentId: "formerext", env });
  await closeOpenClawAgentDatabasesAsync(stateDir);
  const cfg: OpenClawConfig = { agents: { entries: { main: {}, ext: {}, formerext: {} } } };
  const { targets } = await discoverDatabases(stateDir, cfg, env);
  expect(targets.find((target) => target.path === database)?.agentId).toBe("formerext");
});

it("upgrades a folder restored from a backup under the owner its database names", async () => {
  const { env, stateDir, database } = await createDatabases({ archive: "archive", ext: "ext" });
  await closeOpenClawStateDatabaseAsync();
  addRow(
    path.join(stateDir, "state", "openclaw.sqlite"),
    "UPDATE agent_databases SET agent_id = 'ext' WHERE agent_id = 'archive'",
  );
  const cfg: OpenClawConfig = { agents: { entries: { main: {}, ext: {}, archive: {} } } };
  const { registeredAgents, targets } = await discoverDatabases(stateDir, cfg, env);
  expect(registeredAgents.filter((entry) => entry.path === database)).toEqual([
    { agentId: "ext", path: database },
  ]);
  expect(targets.find((target) => target.path === database)?.agentId).toBe("archive");
});

it("leaves the database of a deleted agent alone when it sits in another folder", async () => {
  const { env, stateDir, database } = await createDatabases({ archive: "ext", main: "main" });
  await closeOpenClawStateDatabaseAsync();
  const cfg: OpenClawConfig = { agents: { entries: { main: {}, archive: {} } } };
  const paths = async () =>
    (await discoverDatabases(stateDir, cfg, env)).targets.map((target) => target.path);
  expect(await paths()).toContain(database);
  addRow(
    path.join(stateDir, "state", "openclaw.sqlite"),
    `INSERT INTO agent_deletion_journal
       (agent_id, agent_dir, workspace_dir, sessions_dir, created_at, cleanup_completed, delete_files)
     VALUES ('ext', '', '', '', 1, 1, 0)`,
  );
  expect(await paths()).not.toContain(database);
});
