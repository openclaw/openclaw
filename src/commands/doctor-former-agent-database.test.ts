import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import "../flows/doctor-health.test-support.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadCombinedSessionStoreForGatewayCore } from "../config/sessions/combined-store-gateway.native.js";
import {
  createHeldFormerDatabaseMatcher,
  createUpdateHeldFormerDatabaseMatcher,
  createProtectedFormerOwnerResolver,
  createUpdateHeldFormerDatabaseMatcher,
  readArchivedSessionKeys,
} from "../config/sessions/held-former-database.js";
import { migrateLegacyMainSessionKeys } from "../config/sessions/legacy-main-session-migration.js";
import { seedClaim } from "../config/sessions/legacy-main-session-migration.test-support.js";
import { writeOpenClawConfig } from "../config/test-helpers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { runDoctorHealthFlow } from "../flows/doctor-health.js";
import { listDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import { AGENT_MEDIA_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { listOpenClawRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry-listing.js";
import {
  registerOpenClawAgentDatabase,
  unregisterOpenClawAgentDatabase,
} from "../state/openclaw-agent-db-registry.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-schema-versions.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import * as configFlow from "./doctor-config-flow.js";
import { withDoctorConfigPreflightHome } from "./doctor-config-preflight.test-support.js";
import {
  archiveFormerAgentDatabases,
  findFormerAgentDatabasePaths,
  hasFormerAgentDatabaseWork,
} from "./doctor-former-agent-database.js";
import { prepareDoctorDatabaseMigrations } from "./doctor-schema-migrations.js";
import { runDoctorSessionSqlite } from "./doctor-session-sqlite.js";

const { mocks } = await import("../flows/doctor-health.test-support.js");

beforeEach(async () => {
  mocks.packageRoot.mockReturnValue(undefined);
  mocks.runContributions.mockReset().mockResolvedValue(undefined);
  const actual =
    await vi.importActual<typeof import("./doctor-config-flow.js")>("./doctor-config-flow.js");
  vi.spyOn(configFlow, "loadAndMaybeMigrateDoctorConfig").mockImplementation(
    actual.loadAndMaybeMigrateDoctorConfig,
  );
});

afterEach(async () => {
  await cleanupSessionStateForTest();
  vi.restoreAllMocks();
});

const unflushable = vi.hoisted(() => ({ directory: "" }));

vi.mock("../infra/directory-durability.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/directory-durability.js")>();
  return {
    ...actual,
    syncDirectoryIfSupported: async (directory: string) =>
      directory === unflushable.directory
        ? { status: "unsupported" as const }
        : actual.syncDirectoryIfSupported(directory),
    syncDirectorySync: (directory: string) =>
      directory === unflushable.directory
        ? { status: "unsupported" as const }
        : actual.syncDirectorySync(directory),
  };
});

async function repair() {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
  await runDoctorHealthFlow(runtime, { repair: true, nonInteractive: true });
  expect(runtime.error.mock.calls.flat().join("\n")).toBe("");
  expect(runtime.exit).not.toHaveBeenCalled();
}

const databaseAt = (stateDir: string, directory: string) =>
  path.join(stateDir, "agents", directory, "agent", "openclaw-agent.sqlite");

async function withFormerStore(
  run: (fixture: { stateDir: string; current: string; former: string }) => Promise<void>,
) {
  await withDoctorConfigPreflightHome(async (home) => {
    fs.writeFileSync(path.join(home, "package.json"), '{"name":"openclaw"}');
    mocks.packageRoot.mockReturnValue(home);
    const stateDir = path.join(home, ".openclaw");
    const workspace = path.join(stateDir, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    await writeOpenClawConfig(home, {
      gateway: { mode: "local" },
      plugins: { enabled: false },
      agents: { ownership: "explicit", entries: { scribe: { workspace } } },
    });
    await withEnvAsync({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }, async () => {
      const current = databaseAt(stateDir, "scribe");
      const former = databaseAt(stateDir, "former");
      seedClaim({ databaseAgentId: "scribe", databasePath: current, key: "agent:scribe:now" });
      seedClaim({ databaseAgentId: "scribe", databasePath: former, key: "agent:scribe:retained" });
      await run({ stateDir, current, former });
    });
  });
}

const registeredPaths = () => listOpenClawRegisteredAgentDatabases().map((row) => row.path);
const archiveOf = (stateDir: string, version: number) =>
  path.join(stateDir, "agents", "former", "database-archive", String(version));

const importArchiveOf = (stateDir: string) =>
  path.join(stateDir, "agents", "former", "session-sqlite-import-archive");

function recordMove(stateDir: string, former: string) {
  const target = archiveOf(stateDir, 1);
  const file = String(fs.statSync(former, { bigint: true }).ino);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(
    path.join(target, "archive.json"),
    JSON.stringify({ agentId: "scribe", from: former, file, state: "moving" }),
  );
  return target;
}

async function archive(cfg: OpenClawConfig, extra: NodeJS.ProcessEnv = {}) {
  await closeOpenClawAgentDatabasesAsync();
  const maintenance = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    assertOwnerCurrent: () => {},
  });
  try {
    return await maintenance.run(() =>
      archiveFormerAgentDatabases(cfg, { ...process.env, ...extra }),
    );
  } finally {
    await maintenance.close();
  }
}

const config = (
  entries: Record<
    string,
    { agentDir?: string; cwd?: string; identity?: { avatar: string }; workspace?: string }
  >,
) => ({ agents: { ownership: "explicit", entries } }) as OpenClawConfig;

function sessionKeys(pathname: string) {
  const database = new DatabaseSync(pathname, { readOnly: true });
  try {
    return database.prepare("SELECT session_key FROM session_nodes").all();
  } finally {
    database.close();
  }
}

it("archives the former database and session files, and leaves other files", async () => {
  await withFormerStore(async ({ stateDir, current, former }) => {
    const root = path.join(stateDir, "agents", "former");
    fs.mkdirSync(path.join(root, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(root, "sessions", "sessions.json"), "{}");
    fs.writeFileSync(path.join(root, "notes.txt"), "mine");
    await repair();
    const target = archiveOf(stateDir, 1);
    expect(sessionKeys(path.join(target, "agent", "openclaw-agent.sqlite"))).toEqual([
      { session_key: "agent:scribe:retained" },
    ]);
    expect(fs.readdirSync(importArchiveOf(stateDir))).toEqual([
      expect.stringContaining("sessions.json.imported-"),
    ]);
    expect(fs.readdirSync(root).toSorted()).toEqual([
      "database-archive",
      "notes.txt",
      "session-sqlite-import-archive",
    ]);
    expect(registeredPaths()).toEqual([current]);
    await repair();
    expect(fs.existsSync(former)).toBe(false);
    expect(fs.existsSync(archiveOf(stateDir, 2))).toBe(false);
  });
});

it("imports a session list under the recorded owner before archiving", async () => {
  await withFormerStore(async ({ stateDir }) => {
    const sessions = path.join(stateDir, "agents", "former", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(
      path.join(sessions, "sessions.json"),
      JSON.stringify({ "agent:scribe:listed": { sessionId: "listed", updatedAt: Date.now() } }),
    );
    await repair();
    const database = path.join(archiveOf(stateDir, 1), "agent", "openclaw-agent.sqlite");
    expect(sessionKeys(database)).toEqual(
      expect.arrayContaining([
        { session_key: "agent:scribe:retained" },
        { session_key: "agent:scribe:listed" },
      ]),
    );
  });
});

it("restores the session list an archived database was imported from", async () => {
  await withFormerStore(async ({ stateDir }) => {
    const sessions = path.join(stateDir, "agents", "former", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(
      path.join(sessions, "sessions.json"),
      JSON.stringify({ "agent:scribe:listed": { sessionId: "listed", updatedAt: Date.now() } }),
    );
    await repair();
    const list = path.join(stateDir, "agents", "former", "sessions", "sessions.json");
    expect(fs.existsSync(list)).toBe(false);
    const report = await runDoctorSessionSqlite({
      cfg: config({ scribe: {} }),
      env: { ...process.env },
      mode: "restore",
      allAgents: true,
    });
    expect(report.targets.flatMap((target) => target.issues)).toEqual([]);
    expect(fs.existsSync(list)).toBe(true);
  });
});

it("keeps the folder of an unreadable session list and names the cause", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    const sessions = path.join(stateDir, "agents", "former", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const list = path.join(sessions, "sessions.json");
    fs.writeFileSync(list, "{ broken");
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("SyntaxError");
    expect(fs.existsSync(former)).toBe(true);
    expect(fs.readFileSync(list, "utf8")).toBe("{ broken");
    expect(registeredPaths()).toContain(former);
  });
});

it.each([
  ["cannot write", "sqlite_import_failed"],
  ["fails to start", "import_failed"],
  ["is deferred", "legacy_import_deferred"],
  ["finds a conflicting retained source", "retained_plugin_source_conflict"],
  ["still owes a plugin migration", "plugin_migration_source_retained"],
])("keeps the folder when the import %s, and finishes on the next run", async (_name, code) => {
  await withFormerStore(async ({ stateDir, former }) => {
    const sessions = path.join(stateDir, "agents", "former", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const list = path.join(sessions, "sessions.json");
    fs.writeFileSync(
      list,
      JSON.stringify({ "agent:scribe:listed": { sessionId: "listed", updatedAt: Date.now() } }),
    );
    const sqlite = await import("./doctor-session-sqlite.js");
    const failure = vi.spyOn(sqlite, "runDoctorSessionSqlite").mockResolvedValueOnce({
      targets: [{ issues: [{ code, message: "disk full" }] }],
    } as unknown as Awaited<ReturnType<typeof sqlite.runDoctorSessionSqlite>>);
    const first = await archive(config({ scribe: {} }));
    expect(first.warnings.join("\n")).toContain("disk full");
    expect(fs.existsSync(former)).toBe(true);
    expect(fs.existsSync(list)).toBe(true);
    expect(registeredPaths()).toContain(former);
    failure.mockRestore();
    await archive(config({ scribe: {} }));
    expect(fs.existsSync(former)).toBe(false);
    expect(
      sessionKeys(path.join(archiveOf(stateDir, 1), "agent", "openclaw-agent.sqlite")),
    ).toContainEqual({ session_key: "agent:scribe:listed" });
  });
});

it("hands transcripts without a session list to the importer before archiving", async () => {
  await withFormerStore(async ({ stateDir }) => {
    const sessions = path.join(stateDir, "agents", "former", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, "lone.jsonl"), "{ broken\n");
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("lone.jsonl");
    expect(fs.readdirSync(importArchiveOf(stateDir))).toEqual([
      expect.stringContaining("lone.jsonl.imported-"),
    ]);
  });
});

it("keeps the original of a readable transcript that no agent can claim", async () => {
  await withFormerStore(async ({ stateDir }) => {
    const sessions = path.join(stateDir, "agents", "former", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const timestamp = new Date().toISOString();
    const transcript = [
      { type: "session", version: 3, id: "lone", timestamp, cwd: stateDir },
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp,
        message: { role: "user", content: "hi", timestamp: Date.now() },
      },
    ]
      .map((line) => `${JSON.stringify(line)}\n`)
      .join("");
    fs.writeFileSync(path.join(sessions, "lone.jsonl"), transcript);
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("No unambiguous agent owner");
    const kept = importArchiveOf(stateDir);
    const names = fs.readdirSync(kept);
    expect(names).toEqual([expect.stringContaining("lone.jsonl.imported-")]);
    expect(fs.readFileSync(path.join(kept, names[0]!), "utf8")).toBe(transcript);
  });
});

it("does not import another agent's chats from the list", async () => {
  await withFormerStore(async ({ stateDir }) => {
    const sessions = path.join(stateDir, "agents", "former", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const chat = (sessionId: string) => ({ sessionId, updatedAt: Date.now() });
    fs.writeFileSync(
      path.join(sessions, "sessions.json"),
      JSON.stringify({ "agent:scribe:listed": chat("listed"), "agent:former:legacy": chat("old") }),
    );
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("agent:former:legacy belongs to another agent");
    const keys = sessionKeys(path.join(archiveOf(stateDir, 1), "agent", "openclaw-agent.sqlite"));
    expect(keys).toContainEqual({ session_key: "agent:scribe:listed" });
    expect(keys).not.toContainEqual({ session_key: "agent:former:legacy" });
    const imported = importArchiveOf(stateDir);
    const list = fs.readdirSync(imported).find((name) => name.includes("sessions.json"));
    expect(fs.readFileSync(path.join(imported, list!), "utf8")).toContain("agent:former:legacy");
  });
});

it("archives the folder when another agent's chat has its own transcript", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    const sessions = path.join(stateDir, "agents", "former", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    const chat = (sessionId: string) => ({ sessionId, updatedAt: Date.now() });
    fs.writeFileSync(
      path.join(sessions, "sessions.json"),
      JSON.stringify({ "agent:scribe:listed": chat("listed"), "agent:former:legacy": chat("old") }),
    );
    const header = { type: "session", version: 3, id: "old", cwd: stateDir };
    const transcript = `${JSON.stringify({ ...header, timestamp: new Date().toISOString() })}\n`;
    fs.writeFileSync(path.join(sessions, "old.jsonl"), transcript);
    await archive(config({ scribe: {} }));
    expect(fs.existsSync(former)).toBe(false);
    const kept = importArchiveOf(stateDir);
    const name = fs.readdirSync(kept).find((entry) => entry.includes("old.jsonl"));
    expect(fs.readFileSync(path.join(kept, name!), "utf8")).toBe(transcript);
  });
});

it("keeps the folder while a deferred transcript is still beside the database", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    const sessions = path.join(stateDir, "agents", "former", "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, "owed.jsonl"), "{}\n");
    const sqlite = await import("./doctor-session-sqlite.js");
    vi.spyOn(sqlite, "runDoctorSessionSqlite").mockResolvedValueOnce({
      targets: [{ issues: [{ code: "historical_transcript_deferred", message: "restore it" }] }],
    } as unknown as Awaited<ReturnType<typeof sqlite.runDoctorSessionSqlite>>);
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("restore it");
    expect(fs.existsSync(former)).toBe(true);
  });
});

it("leaves nothing at the old place after listing sessions and running Doctor again", async () => {
  await withFormerStore(async ({ stateDir }) => {
    const root = path.join(stateDir, "agents", "former");
    await repair();
    await closeOpenClawAgentDatabasesAsync();
    const listed = loadCombinedSessionStoreForGatewayCore(config({ scribe: {} }));
    expect(Object.keys(listed.store)).toEqual(["agent:scribe:now"]);
    await repair();
    expect(fs.readdirSync(root)).toEqual(["database-archive"]);
    expect(fs.existsSync(archiveOf(stateDir, 2))).toBe(false);
  });
});

// Windows cannot flush directory handles, so the move proceeds there by design.
it.skipIf(process.platform === "win32").each([
  ["the version folder", (version: string) => version],
  ["the former folder", (version: string) => path.dirname(path.dirname(version))],
  ["an archive parent", (version: string) => path.dirname(version)],
])("keeps the source when %s cannot be flushed", async (_label, pick) => {
  await withFormerStore(async ({ stateDir, former }) => {
    unflushable.directory = pick(archiveOf(stateDir, 1));
    try {
      const result = await archive(config({ scribe: {} }));
      expect(result.warnings.join("\n")).toContain("crash-durable directory synchronization");
      expect(fs.existsSync(former)).toBe(true);
    } finally {
      unflushable.directory = "";
    }
  });
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "renames a folder with an unreadable file without opening it",
  async () => {
    await withFormerStore(async ({ stateDir, former }) => {
      const locked = path.join(path.dirname(former), "locked");
      fs.writeFileSync(locked, "secret", { mode: 0o000 });
      const result = await archive(config({ scribe: {} }));
      expect(result.warnings).toEqual([]);
      expect(fs.existsSync(path.join(archiveOf(stateDir, 1), "agent", "locked"))).toBe(true);
      expect(registeredPaths()).not.toContain(former);
    });
  },
);

it("leaves a folder whose sessions directory is on another filesystem", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    const sessions = path.join(stateDir, "agents", "former", "sessions");
    fs.mkdirSync(sessions);
    const stat = fs.statSync.bind(fs);
    vi.spyOn(fs, "statSync").mockImplementation(((target: fs.PathLike, options?: object) => {
      const stats = stat(target, options)!;
      return target === sessions ? Object.assign(stats, { dev: Number(stats.dev) + 1 }) : stats;
    }) as typeof fs.statSync);
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("on another filesystem");
    expect(fs.existsSync(former)).toBe(true);
    expect(fs.existsSync(archiveOf(stateDir, 1))).toBe(false);
  });
});

it("leaves a folder whose sessions directory is a mount point", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    const sessions = path.join(stateDir, "agents", "former", "sessions");
    fs.mkdirSync(sessions);
    const mounted = fs.realpathSync(sessions).replaceAll(" ", "\\040");
    const read = fs.readFileSync.bind(fs);
    vi.spyOn(fs, "readFileSync").mockImplementation(((
      target: fs.PathOrFileDescriptor,
      o?: never,
    ) =>
      target === "/proc/self/mountinfo"
        ? `36 35 8:1 /data ${mounted} rw - ext4 /dev/sda1 rw\n`
        : read(target, o)) as typeof fs.readFileSync);
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("is a mount point");
    expect(fs.existsSync(former)).toBe(true);
    expect(fs.existsSync(archiveOf(stateDir, 1))).toBe(false);
  });
});

it("does not change the archive when Doctor runs again", async () => {
  await withFormerStore(async ({ stateDir, current }) => {
    const sessions = path.join(stateDir, "agents", "former", "sessions");
    fs.mkdirSync(sessions);
    const header = { type: "session", version: 3, id: "loose", cwd: stateDir };
    fs.writeFileSync(
      path.join(sessions, "loose.jsonl"),
      `${JSON.stringify({ ...header, timestamp: new Date().toISOString() })}\n`,
    );
    await repair();
    const root = path.join(stateDir, "agents", "former");
    const snapshot = () =>
      listDirectoryTreeStrictSync(root)
        .map(({ relativePath }) => {
          const stats = fs.statSync(path.join(root, relativePath));
          return `${relativePath} ${stats.isFile() ? `${stats.size} ${stats.mtimeMs}` : ""}`;
        })
        .toSorted();
    const before = snapshot();
    await repair();
    await repair();
    expect(snapshot()).toEqual(before);
    expect(registeredPaths()).toEqual([current]);
  });
});

it.skipIf(process.platform === "win32")(
  "archives a database registered through a link to the state folder",
  async () => {
    await withFormerStore(async ({ stateDir, former }) => {
      await closeOpenClawAgentDatabasesAsync();
      const alias = `${stateDir}-alias`;
      fs.symlinkSync(stateDir, alias);
      const registeredAs = databaseAt(alias, "former");
      unregisterOpenClawAgentDatabase({ agentId: "scribe", path: former });
      registerOpenClawAgentDatabase({ agentId: "scribe", path: registeredAs });
      const result = await archive(config({ scribe: {} }));
      expect(result.warnings).toEqual([]);
      expect(fs.existsSync(former)).toBe(false);
      expect(registeredPaths()).not.toContain(registeredAs);
    });
  },
);

it("finishes an interrupted archive on the next run", async () => {
  await withFormerStore(async ({ stateDir, current, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    const target = recordMove(stateDir, former);
    fs.renameSync(path.dirname(former), path.join(target, "agent"));
    await repair();
    expect(registeredPaths()).toEqual([current]);
  });
});

it("applies the same safeguards to an interrupted archive", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    recordMove(stateDir, former);
    await archive(config({ scribe: {}, clerk: { agentDir: path.dirname(former) } }));
    await archive(config({ scribe: {}, former: {} }));
    expect(fs.existsSync(former)).toBe(true);
  });
});

it("keeps the registration when an interrupted archive has no database", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    recordMove(stateDir, former);
    fs.rmSync(former);
    await archive(config({ scribe: {} }));
    expect(registeredPaths()).toContain(former);
  });
});

it("keeps the registration when the moved database has no readable owner", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    const target = recordMove(stateDir, former);
    fs.renameSync(path.dirname(former), path.join(target, "agent"));
    const moved = path.join(target, "agent", "openclaw-agent.sqlite");
    fs.writeFileSync(`${moved}.empty`, "");
    fs.renameSync(`${moved}.empty`, moved);
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("owner could not be read");
    expect(registeredPaths()).toContain(former);
  });
});

it.each([
  ["no source path", { agentId: "scribe", state: "moving" }],
  ["a numeric source path", { agentId: "scribe", from: 1, state: "moving" }],
  ["no content", null],
])("ignores an archive manifest with %s", async (_label, manifest) => {
  await withFormerStore(async ({ stateDir, former }) => {
    fs.mkdirSync(archiveOf(stateDir, 1), { recursive: true });
    fs.writeFileSync(path.join(archiveOf(stateDir, 1), "archive.json"), JSON.stringify(manifest));
    await archive(config({ scribe: {} }));
    expect(fs.existsSync(former)).toBe(false);
  });
});

it("keeps the registration when the archived database is not the recorded one", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    const target = recordMove(stateDir, former);
    fs.renameSync(path.dirname(former), path.join(target, "agent"));
    seedClaim({ databaseAgentId: "scribe", databasePath: former, key: "agent:scribe:other" });
    await closeOpenClawAgentDatabasesAsync();
    fs.renameSync(former, path.join(target, "agent", "openclaw-agent.sqlite"));
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("keep that file");
    expect(result.warnings.join("\n")).not.toContain("delete that file");
    expect(registeredPaths()).toContain(former);
  });
});

it("checks the archived database for pending work when the source has moved", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    const target = recordMove(stateDir, former);
    fs.renameSync(path.dirname(former), path.join(target, "agent"));
    expect(findFormerAgentDatabasePaths(config({ scribe: {} }), { ...process.env })).toEqual([
      path.join(target, "agent", "openclaw-agent.sqlite"),
    ]);
  });
});

it("keeps repairing when the archive folder is a file", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    fs.writeFileSync(path.join(stateDir, "agents", "former", "database-archive"), "x");
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("Could not archive");
    expect(fs.existsSync(former)).toBe(true);
  });
});

it("retries a move that failed before the database left its folder", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    recordMove(stateDir, former);
    seedClaim({ databaseAgentId: "scribe", databasePath: former, key: "agent:scribe:later" });
    await archive(config({ scribe: {} }));
    const moved = path.join(archiveOf(stateDir, 1), "agent", "openclaw-agent.sqlite");
    const file = String(fs.statSync(moved, { bigint: true }).ino);
    expect(fs.existsSync(former)).toBe(false);
    expect(
      JSON.parse(fs.readFileSync(path.join(archiveOf(stateDir, 1), "archive.json"), "utf8")),
    ).toMatchObject({
      file,
      state: "archived",
    });
  });
});

it("leaves a different database that appeared before the move", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    recordMove(stateDir, former);
    fs.renameSync(former, `${former}.original`);
    seedClaim({ databaseAgentId: "scribe", databasePath: former, key: "agent:scribe:other" });
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("not the database recorded");
    expect(fs.existsSync(former)).toBe(true);
    expect(registeredPaths()).toContain(former);
  });
});

it("leaves a folder that memory search indexes as a whole", async () => {
  await withFormerStore(async ({ former }) => {
    const cfg = config({ scribe: {} });
    cfg.memory = { search: { extraPaths: [path.dirname(path.dirname(former))] } };
    await archive(cfg);
    expect(fs.existsSync(former)).toBe(true);
  });
});

it("leaves a database that is a symbolic link", async () => {
  await withFormerStore(async ({ former }) => {
    await closeOpenClawAgentDatabasesAsync();
    const retained = path.join(path.dirname(path.dirname(former)), "retained.sqlite");
    fs.renameSync(former, retained);
    fs.symlinkSync("../retained.sqlite", former);
    await archive(config({ scribe: {} }));
    expect(fs.lstatSync(former).isSymbolicLink()).toBe(true);
    expect(registeredPaths()).toContain(former);
  });
});

it("does not archive a database put back over an interrupted move", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    const target = recordMove(stateDir, former);
    fs.renameSync(path.dirname(former), path.join(target, "agent"));
    seedClaim({ databaseAgentId: "scribe", databasePath: former, key: "agent:scribe:other" });
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("keep that file");
    expect(result.warnings.join("\n")).not.toContain("delete that file");
    expect(fs.existsSync(former)).toBe(true);
    expect(registeredPaths()).toContain(former);
  });
});

it("leaves a folder used by a setting relative to a workspace", async () => {
  await withFormerStore(async ({ former }) => {
    const cfg = config({ scribe: { workspace: path.join(path.dirname(former), "../../../ws") } });
    cfg.memory = { search: { extraPaths: ["../agents/former/sessions"] } };
    await archive(cfg);
    expect(fs.existsSync(former)).toBe(true);
  });
});

it.each(["configured", "written in IDENTITY.md"])(
  "leaves a folder holding the avatar %s relative to a parent workspace",
  async (source) => {
    await withFormerStore(async ({ stateDir, former }) => {
      const workspace = path.dirname(stateDir);
      const avatar = ".openclaw/agents/former/agent/avatar.png";
      fs.writeFileSync(path.join(workspace, avatar), "x");
      if (source !== "configured") {
        fs.writeFileSync(path.join(workspace, "IDENTITY.md"), `- Avatar: ${avatar}\n`);
      }
      const identity = source === "configured" ? { avatar } : undefined;
      await archive(config({ scribe: { workspace, identity } }));
      expect(fs.existsSync(former)).toBe(true);
    });
  },
);

it("keeps repairing when an archive record points through a file", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    const blocked = databaseAt(stateDir, "gone");
    fs.mkdirSync(path.dirname(path.dirname(blocked)), { recursive: true });
    fs.writeFileSync(path.dirname(blocked), "x");
    fs.mkdirSync(archiveOf(stateDir, 1), { recursive: true });
    fs.writeFileSync(
      path.join(archiveOf(stateDir, 1), "archive.json"),
      JSON.stringify({ agentId: "scribe", from: blocked, state: "moving" }),
    );
    await archive(config({ scribe: {} }));
    expect(fs.existsSync(former)).toBe(false);
  });
});

it("leaves a database whose owner cannot be read", async () => {
  await withFormerStore(async ({ former }) => {
    await closeOpenClawAgentDatabasesAsync();
    fs.writeFileSync(`${former}.empty`, "");
    fs.renameSync(`${former}.empty`, former);
    await archive(config({ scribe: {} }));
    expect(fs.existsSync(former)).toBe(true);
  });
});

it("treats any spelling of the main folder as main", async () => {
  await withFormerStore(async ({ stateDir }) => {
    const main = databaseAt(stateDir, "Main");
    seedClaim({ databaseAgentId: "scribe", databasePath: main, key: "agent:scribe:main-folder" });
    await archive(config({ scribe: {} }));
    expect(fs.existsSync(main)).toBe(true);
  });
});

it("leaves a folder used by a workspace relative to the working directory", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    const cwd = process.cwd();
    process.chdir(path.dirname(stateDir));
    try {
      const workspace = path.join(".openclaw", "agents", "former", "agent", "workspace");
      await archive(config({ scribe: { workspace } }));
    } finally {
      process.chdir(cwd);
    }
    expect(fs.existsSync(former)).toBe(true);
  });
});

it("ignores stray and unreadable files in the archive", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    fs.mkdirSync(archiveOf(stateDir, 1), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "agents", ".DS_Store"), "x");
    fs.writeFileSync(path.join(archiveOf(stateDir, 1), "archive.json"), "{");
    await archive(config({ scribe: {} }));
    expect(fs.existsSync(former)).toBe(false);
    expect(fs.existsSync(path.join(archiveOf(stateDir, 2), "agent"))).toBe(true);
  });
});

it("leaves a symlinked former folder", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    const root = path.join(stateDir, "agents", "former");
    fs.renameSync(root, `${root}-real`);
    fs.symlinkSync(`${root}-real`, root);
    await archive(config({ scribe: {} }));
    expect(fs.existsSync(former)).toBe(true);
  });
});

it("keeps the registry entry of a missing database that Doctor did not move", async () => {
  await withFormerStore(async ({ current, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    fs.renameSync(former, `${former}.elsewhere`);
    await repair();
    expect(registeredPaths()).toEqual(expect.arrayContaining([current, former]));
  });
});

it.each([
  [
    "an agent working directory",
    (former: string) => config({ scribe: { cwd: path.dirname(former) } }),
  ],
  [
    "the default working directory",
    (former: string) => {
      const cfg = config({ scribe: {} });
      cfg.agents!.defaults = { cwd: path.relative(process.cwd(), path.dirname(former)) };
      return cfg;
    },
  ],
  [
    "a workspace that is its former folder",
    (former: string) => config({ scribe: { workspace: path.dirname(path.dirname(former)) } }),
  ],
  [
    "a workspace that is the agents folder",
    (former: string) =>
      config({ scribe: { workspace: path.dirname(path.dirname(path.dirname(former))) } }),
  ],
  [
    "another agent directory setting",
    (former: string) => config({ scribe: {}, clerk: { agentDir: path.dirname(former) } }),
  ],
  [
    "a workspace inside its agent folder",
    (former: string) =>
      config({ scribe: { workspace: path.join(path.dirname(former), "workspace") } }),
  ],
])("leaves a database used by %s", async (_label, buildConfig) => {
  await withFormerStore(async ({ former }) => {
    await archive(buildConfig(former));
    expect(fs.existsSync(former)).toBe(true);
  });
});

it("leaves a database that two agents have registered", async () => {
  await withFormerStore(async ({ former }) => {
    await closeOpenClawAgentDatabasesAsync();
    registerOpenClawAgentDatabase({ agentId: "clerk", path: former });
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("clerk");
    expect(fs.existsSync(former)).toBe(true);
  });
});

it("leaves a hard-linked database", async () => {
  await withFormerStore(async ({ former }) => {
    await closeOpenClawAgentDatabasesAsync();
    fs.linkSync(former, `${former}.link`);
    await archive(config({ scribe: {} }));
    expect(fs.existsSync(former)).toBe(true);
  });
});

function setSchemaVersion(pathname: string, version: number) {
  const database = new DatabaseSync(pathname);
  try {
    database.exec(
      `UPDATE schema_meta SET schema_version = ${version}; PRAGMA user_version = ${version}`,
    );
  } finally {
    database.close();
  }
}

function schemaVersion(pathname: string) {
  const database = new DatabaseSync(pathname, { readOnly: true });
  try {
    return database.prepare("PRAGMA user_version").get()?.user_version;
  } finally {
    database.close();
  }
}

it("upgrades an archived database without registering it", async () => {
  await withFormerStore(async ({ stateDir, current }) => {
    await archive(config({ scribe: {} }));
    const database = path.join(archiveOf(stateDir, 1), "agent", "openclaw-agent.sqlite");
    setSchemaVersion(database, OPENCLAW_AGENT_SCHEMA_VERSION - 1);
    await repair();
    expect(schemaVersion(database)).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
    expect(sessionKeys(database)).toEqual([{ session_key: "agent:scribe:retained" }]);
    expect(registeredPaths()).toEqual([current]);
    expect(fs.readdirSync(path.dirname(database))).toEqual(["openclaw-agent.sqlite"]);
  });
});

it("does not upgrade an archived database during an update", async () => {
  await withFormerStore(async ({ stateDir }) => {
    await archive(config({ scribe: {} }));
    const database = path.join(archiveOf(stateDir, 1), "agent", "openclaw-agent.sqlite");
    setSchemaVersion(database, OPENCLAW_AGENT_SCHEMA_VERSION - 1);
    await withEnvAsync({ OPENCLAW_UPDATE_IN_PROGRESS: "1" }, () => archive(config({ scribe: {} })));
    expect(schemaVersion(database)).toBe(OPENCLAW_AGENT_SCHEMA_VERSION - 1);
  });
});

it("keeps a file the operator put beside an archived database", async () => {
  await withFormerStore(async ({ stateDir }) => {
    await archive(config({ scribe: {} }));
    const database = path.join(archiveOf(stateDir, 1), "agent", "openclaw-agent.sqlite");
    fs.writeFileSync(`${database}.upgrade`, "mine");
    const beside = path.join(archiveOf(stateDir, 1), "upgrade-staging");
    fs.mkdirSync(beside);
    fs.writeFileSync(path.join(beside, "note"), "mine");
    setSchemaVersion(database, OPENCLAW_AGENT_SCHEMA_VERSION - 1);
    await archive(config({ scribe: {} }));
    expect(schemaVersion(database)).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
    expect(fs.readFileSync(`${database}.upgrade`, "utf8")).toBe("mine");
    expect(fs.readFileSync(path.join(beside, "note"), "utf8")).toBe("mine");
    expect(
      fs
        .readdirSync(archiveOf(stateDir, 1))
        .filter((name) => name.startsWith(".openclaw-upgrade-")),
    ).toEqual([]);
  });
});

it("removes the copy an interrupted upgrade left, and nothing else", async () => {
  await withFormerStore(async ({ stateDir }) => {
    await archive(config({ scribe: {} }));
    const version = archiveOf(stateDir, 1);
    const abandoned = path.join(version, ".openclaw-upgrade-old");
    const kept = path.join(version, ".openclaw-upgrade-notes");
    for (const [directory, names] of [
      [abandoned, ["openclaw-doctor-staging", "openclaw-agent.sqlite"]],
      [kept, ["openclaw-agent.sqlite.backup"]],
    ] as const) {
      fs.mkdirSync(directory);
      for (const name of names) {
        fs.writeFileSync(path.join(directory, name), "x");
      }
    }
    setSchemaVersion(
      path.join(version, "agent", "openclaw-agent.sqlite"),
      OPENCLAW_AGENT_SCHEMA_VERSION - 1,
    );
    await archive(config({ scribe: {} }));
    expect(fs.existsSync(abandoned)).toBe(false);
    expect(fs.existsSync(kept)).toBe(true);
  });
});

it("leaves legacy main keys alone while a former database is in place during an update", async () => {
  await withFormerStore(async ({ current }) => {
    seedClaim({ databaseAgentId: "scribe", databasePath: current, key: "agent:main:notes" });
    await closeOpenClawAgentDatabasesAsync();
    const result = await migrateLegacyMainSessionKeys({
      cfg: config({ scribe: {} }),
      env: { ...process.env, OPENCLAW_UPDATE_IN_PROGRESS: "1" },
      mode: "doctor-fix",
    });
    expect(result.complete).toBe(false);
    expect(result.warnings.join("\n")).toContain("deferred legacy-main session migration");
    const database = new DatabaseSync(current, { readOnly: true });
    const keys = database.prepare("SELECT session_key AS key FROM session_nodes").all();
    database.close();
    expect(keys.map((row) => row.key)).toContain("agent:main:notes");
  });
});

it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
  "keeps matching when another registration cannot be inspected",
  async () => {
    await withFormerStore(async ({ stateDir, former }) => {
      const elsewhere = path.join(stateDir, "old-profile", "agents", "retired");
      const unreadable = path.join(elsewhere, "agent", "openclaw-agent.sqlite");
      seedClaim({ databaseAgentId: "scribe", databasePath: unreadable, key: "agent:scribe:old" });
      await closeOpenClawAgentDatabasesAsync();
      fs.chmodSync(elsewhere, 0o000);
      try {
        const held = createHeldFormerDatabaseMatcher(config({ scribe: {} }), process.env);
        expect(held(former)).toBe(true);
        expect(held(unreadable)).toBe(false);
      } finally {
        fs.chmodSync(elsewhere, 0o700);
      }
    });
  },
);

it("does not read a former database while the legacy-main owner is unresolved", async () => {
  await withFormerStore(async ({ former }) => {
    seedClaim({ databaseAgentId: "scribe", databasePath: former, key: "agent:main:archived" });
    await closeOpenClawAgentDatabasesAsync();
    const result = await migrateLegacyMainSessionKeys({
      cfg: config({ scribe: {}, coder: {} }),
      env: { ...process.env, OPENCLAW_UPDATE_IN_PROGRESS: "1" },
      mode: "doctor-fix",
    });
    expect(result.complete).toBe(false);
    expect(result.outcomes.map((outcome) => outcome.kind)).toEqual(["not-armed"]);
  });
});

it.runIf(process.platform !== "win32")(
  "keeps a database an agent directory variable reaches through a link",
  async () => {
    await withFormerStore(async ({ stateDir, former }) => {
      const link = path.join(stateDir, "linked-agent");
      fs.symlinkSync(path.dirname(former), link, "dir");
      await closeOpenClawAgentDatabasesAsync();
      const held = createHeldFormerDatabaseMatcher(config({ scribe: {} }), {
        ...process.env,
        OPENCLAW_AGENT_DIR: link,
      });
      expect(held(former)).toBe(false);
    });
  },
);

it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
  "keeps matching when a configured database cannot be inspected",
  async () => {
    await withFormerStore(async ({ stateDir, former }) => {
      const locked = path.join(stateDir, "locked");
      const agentDir = path.join(locked, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      await closeOpenClawAgentDatabasesAsync();
      fs.chmodSync(locked, 0o000);
      try {
        const held = createHeldFormerDatabaseMatcher(config({ scribe: {}, coder: { agentDir } }), {
          ...process.env,
        });
        expect(held(former)).toBe(true);
      } finally {
        fs.chmodSync(locked, 0o700);
      }
    });
  },
);

it("does not call a directly configured former database hidden during an update", async () => {
  await withFormerStore(async ({ former }) => {
    await closeOpenClawAgentDatabasesAsync();
    const result = await archive(config({ scribe: { agentDir: path.dirname(former) } }), {
      OPENCLAW_UPDATE_IN_PROGRESS: "1",
    });
    expect(result.warnings.join("\n")).not.toContain("chats are not shown");
    expect(fs.existsSync(former)).toBe(true);
  });
});

it("says why a hidden former database cannot be archived yet", async () => {
  await withFormerStore(async ({ former }) => {
    const workspace = path.join(path.dirname(former), "ws");
    fs.mkdirSync(workspace);
    await closeOpenClawAgentDatabasesAsync();
    const result = await archive(config({ scribe: { workspace } }), {
      OPENCLAW_UPDATE_IN_PROGRESS: "1",
    });
    expect(result.warnings.join("\n")).toContain("It cannot be archived yet");
  });
});

it("keeps a restored session list of an archived database out of discovery", async () => {
  await withFormerStore(async ({ former }) => {
    await repair();
    const held = createHeldFormerDatabaseMatcher(config({ scribe: {} }), { ...process.env });
    expect(held(former)).toBe(true);
  });
});

it("keeps the registered owner for a former database in a protected folder", async () => {
  await withFormerStore(async ({ former }) => {
    const workspace = path.join(path.dirname(former), "ws");
    fs.mkdirSync(workspace);
    const owner = createProtectedFormerOwnerResolver(config({ scribe: { workspace } }), {
      ...process.env,
    });
    expect(owner(former)).toBe("scribe");
  });
});

it("keeps an archived store out of ordinary imports but not an empty archive folder", async () => {
  await withFormerStore(async ({ former }) => {
    const empty = path.join(path.dirname(path.dirname(former)), "database-archive");
    const absent = `${former}.absent`;
    fs.mkdirSync(empty);
    expect(
      createUpdateHeldFormerDatabaseMatcher(config({ scribe: {} }), { ...process.env })(absent),
    ).toBe(false);
    fs.rmdirSync(empty);
    await repair();
    expect(
      createUpdateHeldFormerDatabaseMatcher(config({ scribe: {} }), { ...process.env })(former),
    ).toBe(true);
  });
});

it("remembers that an archived database holds main chats", async () => {
  await withFormerStore(async ({ former }) => {
    seedClaim({ databaseAgentId: "scribe", databasePath: former, key: "agent:main:archived" });
    await repair();
    expect(
      [...readArchivedSessionKeys({ ...process.env }).keys].some((key) =>
        key.startsWith("agent:main:"),
      ),
    ).toBe(true);
    expect(
      [...readArchivedSessionKeys({ ...process.env }).keys].some((key) =>
        key.startsWith("agent:other:"),
      ),
    ).toBe(false);
  });
});

it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
  "warns during an update when another registration cannot be inspected",
  async () => {
    await withFormerStore(async ({ stateDir }) => {
      const locked = path.join(stateDir, "old-profile");
      seedClaim({
        databaseAgentId: "scribe",
        databasePath: path.join(locked, "agents", "retired", "agent", "openclaw-agent.sqlite"),
        key: "agent:scribe:old",
      });
      await closeOpenClawAgentDatabasesAsync();
      fs.chmodSync(locked, 0o000);
      try {
        const result = await archive(config({ scribe: {} }), { OPENCLAW_UPDATE_IN_PROGRESS: "1" });
        expect(result.warnings.join("\n")).toContain("chats are not shown");
      } finally {
        fs.chmodSync(locked, 0o700);
      }
    });
  },
);

it("restores an archived list selected by a state-relative store path", async () => {
  await withFormerStore(async ({ stateDir }) => {
    const list = path.join(stateDir, "agents", "former", "sessions", "sessions.json");
    fs.mkdirSync(path.dirname(list), { recursive: true });
    fs.writeFileSync(
      list,
      JSON.stringify({ "agent:scribe:listed": { sessionId: "listed", updatedAt: Date.now() } }),
    );
    await repair();
    await runDoctorSessionSqlite({
      cfg: config({ scribe: {} }),
      env: { ...process.env },
      mode: "restore",
      store: path.join("agents", "former", "sessions", "sessions.json"),
      agent: "Scribe",
    });
    expect(fs.existsSync(list)).toBe(true);
  });
});

it("hides a former database from repairs only during an update", async () => {
  await withFormerStore(async ({ former }) => {
    const cfg = config({ scribe: {} });
    expect(createUpdateHeldFormerDatabaseMatcher(cfg, process.env)(former)).toBe(false);
    const env = { ...process.env, OPENCLAW_UPDATE_IN_PROGRESS: "1" };
    expect(createUpdateHeldFormerDatabaseMatcher(cfg, env)(former)).toBe(true);
  });
});

it("leaves an archived database unchanged when its upgrade fails", async () => {
  await withFormerStore(async ({ stateDir }) => {
    await archive(config({ scribe: {} }));
    const database = path.join(archiveOf(stateDir, 1), "agent", "openclaw-agent.sqlite");
    setSchemaVersion(database, OPENCLAW_AGENT_SCHEMA_VERSION - 1);
    const broken = new DatabaseSync(database);
    broken.exec("CREATE TABLE session_transcript_files (id TEXT)");
    broken.close();
    const before = fs.readFileSync(database);
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("left unchanged");
    expect(fs.readFileSync(database).equals(before)).toBe(true);
    expect(fs.readdirSync(path.dirname(database))).toEqual(["openclaw-agent.sqlite"]);
  });
});

it("does not upgrade an archive that still needs the media migration", async () => {
  await withFormerStore(async ({ stateDir }) => {
    await archive(config({ scribe: {} }));
    const database = path.join(archiveOf(stateDir, 1), "agent", "openclaw-agent.sqlite");
    setSchemaVersion(database, AGENT_MEDIA_SCHEMA_VERSION - 1);
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("media migration");
    expect(schemaVersion(database)).toBe(AGENT_MEDIA_SCHEMA_VERSION - 1);
  });
});

it("skips a linked or broken archive entry and carries on", async () => {
  await withFormerStore(async ({ stateDir }) => {
    await archive(config({ scribe: {} }));
    const first = archiveOf(stateDir, 1);
    const outside = path.join(stateDir, "outside");
    fs.renameSync(path.join(first, "agent"), outside);
    fs.symlinkSync(outside, path.join(first, "agent"), "junction");
    const linked = path.join(outside, "openclaw-agent.sqlite");
    setSchemaVersion(linked, OPENCLAW_AGENT_SCHEMA_VERSION - 1);
    const broken = archiveOf(stateDir, 2);
    fs.mkdirSync(broken);
    fs.copyFileSync(path.join(first, "archive.json"), path.join(broken, "archive.json"));
    fs.writeFileSync(path.join(broken, "agent"), "");
    await archive(config({ scribe: {} }));
    expect(schemaVersion(linked)).toBe(OPENCLAW_AGENT_SCHEMA_VERSION - 1);
  });
});

it.skipIf(process.platform === "win32")("leaves an archive reached through a link", async () => {
  await withFormerStore(async ({ stateDir }) => {
    await archive(config({ scribe: {} }));
    const root = path.dirname(archiveOf(stateDir, 1));
    const moved = path.join(stateDir, "moved-archive");
    fs.renameSync(root, moved);
    fs.symlinkSync(moved, root);
    const database = path.join(moved, "1", "agent", "openclaw-agent.sqlite");
    setSchemaVersion(database, OPENCLAW_AGENT_SCHEMA_VERSION - 1);
    await archive(config({ scribe: {} }));
    expect(schemaVersion(database)).toBe(OPENCLAW_AGENT_SCHEMA_VERSION - 1);
  });
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "carries on past an agent folder that cannot be read",
  async () => {
    await withFormerStore(async ({ stateDir, former }) => {
      const closed = path.join(stateDir, "agents", "closed");
      fs.mkdirSync(closed, { mode: 0o000 });
      try {
        await archive(config({ scribe: {} }));
        expect(fs.existsSync(former)).toBe(false);
      } finally {
        fs.chmodSync(closed, 0o700);
      }
    });
  },
);

it("only warns during an update and hides the former database from readers", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    const env = { ...process.env, OPENCLAW_UPDATE_IN_PROGRESS: "1" };
    await closeOpenClawAgentDatabasesAsync();
    const maintenance = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertOwnerCurrent: () => {},
    });
    const result = await maintenance.run(() =>
      archiveFormerAgentDatabases(config({ scribe: {} }), env),
    );
    await maintenance.close();
    expect(result.warnings.join("\n")).toContain("openclaw doctor --fix");
    expect(fs.existsSync(former)).toBe(true);
    expect(fs.existsSync(archiveOf(stateDir, 1))).toBe(false);
    expect(registeredPaths()).toContain(former);
    const held = createHeldFormerDatabaseMatcher(config({ scribe: {} }), env);
    expect(held(former)).toBe(true);
    expect(held(databaseAt(stateDir, "scribe"))).toBe(false);
  });
});

it("never hides a former folder that the agent is configured to use", async () => {
  await withFormerStore(async ({ former }) => {
    const agentDir = path.dirname(former);
    const held = createHeldFormerDatabaseMatcher(config({ scribe: { agentDir } }), process.env);
    expect(held(former)).toBe(false);
    const overridden = createHeldFormerDatabaseMatcher(config({ scribe: {} }), {
      ...process.env,
      OPENCLAW_AGENT_DIR: agentDir,
    });
    expect(overridden(former)).toBe(false);
  });
});

it("reports an outdated archived database as pending work outside updates", async () => {
  await withFormerStore(async ({ stateDir }) => {
    await archive(config({ scribe: {} }));
    const database = path.join(archiveOf(stateDir, 1), "agent", "openclaw-agent.sqlite");
    const pending = (env: NodeJS.ProcessEnv = {}) =>
      hasFormerAgentDatabaseWork(config({ scribe: {} }), { ...process.env, ...env });
    expect(pending()).toBe(false);
    setSchemaVersion(database, OPENCLAW_AGENT_SCHEMA_VERSION - 1);
    expect(pending()).toBe(true);
    expect(pending({ OPENCLAW_UPDATE_IN_PROGRESS: "1" })).toBe(false);
  });
});

it("keeps a folder that holds a linked working directory", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    const elsewhere = path.join(stateDir, "elsewhere");
    fs.mkdirSync(elsewhere);
    const cwd = path.join(stateDir, "agents", "former", "agent", "work");
    fs.symlinkSync(elsewhere, cwd, "junction");
    await archive(config({ scribe: { cwd } }));
    expect(fs.existsSync(former)).toBe(true);
    expect(fs.lstatSync(cwd).isSymbolicLink()).toBe(true);
  });
});

it("repairs a former store that an older release left behind", async () => {
  await withFormerStore(async ({ stateDir, current, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    setSchemaVersion(current, OPENCLAW_AGENT_SCHEMA_VERSION - 1);
    setSchemaVersion(former, OPENCLAW_AGENT_SCHEMA_VERSION - 1);
    const shared = new DatabaseSync(path.join(stateDir, "state", "openclaw.sqlite"));
    shared.exec(`UPDATE agent_databases SET schema_version = ${OPENCLAW_AGENT_SCHEMA_VERSION - 1}`);
    shared.close();
    await repair();
    expect(
      sessionKeys(path.join(archiveOf(stateDir, 1), "agent", "openclaw-agent.sqlite")),
    ).toEqual([{ session_key: "agent:scribe:retained" }]);
    expect(registeredPaths()).toEqual([current]);
  });
});

it("repairs a former store after an earlier Doctor upgraded only the files", async () => {
  await withFormerStore(async ({ stateDir, current }) => {
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    const shared = new DatabaseSync(path.join(stateDir, "state", "openclaw.sqlite"));
    shared.exec(`UPDATE agent_databases SET schema_version = ${OPENCLAW_AGENT_SCHEMA_VERSION - 1}`);
    shared.close();
    await repair();
    expect(fs.existsSync(path.join(archiveOf(stateDir, 1), "archive.json"))).toBe(true);
    expect(registeredPaths()).toEqual([current]);
  });
});

it("archives a former store that still has an older schema", async () => {
  await withFormerStore(async ({ stateDir, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    setSchemaVersion(former, OPENCLAW_AGENT_SCHEMA_VERSION - 1);
    await archive(config({ scribe: {} }));
    expect(fs.existsSync(former)).toBe(false);
    expect(fs.existsSync(path.join(archiveOf(stateDir, 1), "archive.json"))).toBe(true);
  });
});

it("leaves an older former store that records another owner", async () => {
  await withFormerStore(async ({ former }) => {
    await closeOpenClawAgentDatabasesAsync();
    setSchemaVersion(former, OPENCLAW_AGENT_SCHEMA_VERSION - 1);
    const database = new DatabaseSync(former);
    database.exec("UPDATE schema_meta SET agent_id = 'other'");
    database.close();
    fs.copyFileSync(former, `${former}.next`);
    fs.renameSync(`${former}.next`, former);
    await archive(config({ scribe: {} }));
    expect(fs.existsSync(former)).toBe(true);
  });
});

it("leaves an older former store that records another schema role", async () => {
  await withFormerStore(async ({ former }) => {
    await closeOpenClawAgentDatabasesAsync();
    setSchemaVersion(former, OPENCLAW_AGENT_SCHEMA_VERSION - 1);
    const database = new DatabaseSync(former);
    database.exec("UPDATE schema_meta SET role = 'global'");
    database.close();
    fs.copyFileSync(former, `${former}.next`);
    fs.renameSync(`${former}.next`, former);
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings.join("\n")).toContain("has schema role global");
    expect(fs.existsSync(former)).toBe(true);
  });
});

it("keeps a stale registration whose schema metadata is still old", async () => {
  await withFormerStore(async ({ former }) => {
    await closeOpenClawAgentDatabasesAsync();
    const database = new DatabaseSync(former);
    database.exec(`UPDATE schema_meta SET schema_version = ${OPENCLAW_AGENT_SCHEMA_VERSION - 1}`);
    database.close();
    fs.copyFileSync(former, `${former}.next`);
    fs.renameSync(`${former}.next`, former);
    const find = () =>
      listOpenClawRegisteredAgentDatabases({ includeIncompatibleSchemaVersions: true }).find(
        (row) => row.path === former,
      )!;
    registerOpenClawAgentDatabase({
      agentId: find().agentId,
      path: former,
      schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION - 1,
    });
    await closeOpenClawAgentDatabasesAsync();
    const maintenance = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertOwnerCurrent: () => {},
    });
    try {
      await maintenance.run(() =>
        prepareDoctorDatabaseMigrations({
          env: { ...process.env },
          check: undefined,
          databasePaths: [],
          agentDatabaseTargets: [],
          pendingDatabasePaths: [],
          verifiedSnapshots: [],
        }),
      );
    } finally {
      await maintenance.close();
    }
    expect(find().schemaVersion).toBe(OPENCLAW_AGENT_SCHEMA_VERSION - 1);
  });
});

it("keeps a stale registration whose database records another schema role", async () => {
  await withFormerStore(async ({ former }) => {
    await closeOpenClawAgentDatabasesAsync();
    const database = new DatabaseSync(former);
    database.exec("UPDATE schema_meta SET role = 'global'");
    database.close();
    fs.copyFileSync(former, `${former}.next`);
    fs.renameSync(`${former}.next`, former);
    const find = () =>
      listOpenClawRegisteredAgentDatabases({ includeIncompatibleSchemaVersions: true }).find(
        (row) => row.path === former,
      )!;
    registerOpenClawAgentDatabase({
      agentId: find().agentId,
      path: former,
      schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION - 1,
    });
    await closeOpenClawAgentDatabasesAsync();
    const maintenance = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertOwnerCurrent: () => {},
    });
    let warnings = "";
    try {
      const result = await maintenance.run(() =>
        prepareDoctorDatabaseMigrations({
          env: { ...process.env },
          check: undefined,
          databasePaths: [],
          agentDatabaseTargets: [],
          pendingDatabasePaths: [],
          verifiedSnapshots: [],
        }),
      );
      warnings = result.warnings.join("\n");
    } finally {
      await maintenance.close();
    }
    expect(warnings).toContain("has schema role global");
    expect(find().schemaVersion).toBe(OPENCLAW_AGENT_SCHEMA_VERSION - 1);
  });
});

it("finishes when a stale registered database cannot be read", async () => {
  await withFormerStore(async ({ stateDir }) => {
    const unreadable = databaseAt(stateDir, "locked");
    fs.mkdirSync(unreadable, { recursive: true });
    registerOpenClawAgentDatabase({
      agentId: "locked",
      path: unreadable,
      schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION - 1,
    });
    await closeOpenClawAgentDatabasesAsync();
    const maintenance = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertOwnerCurrent: () => {},
    });
    try {
      const result = await maintenance.run(() =>
        prepareDoctorDatabaseMigrations({
          env: { ...process.env },
          check: undefined,
          databasePaths: [],
          agentDatabaseTargets: [],
          pendingDatabasePaths: [],
          verifiedSnapshots: [],
        }),
      );
      expect(result.warnings.join("\n")).toContain(unreadable);
    } finally {
      await maintenance.close();
    }
  });
});

it("leaves the main agent folder", async () => {
  await withFormerStore(async ({ stateDir }) => {
    const main = databaseAt(stateDir, "main");
    seedClaim({ databaseAgentId: "scribe", databasePath: main, key: "agent:scribe:main-folder" });
    await archive(config({ scribe: {} }));
    expect(fs.existsSync(main)).toBe(true);
  });
});

it("does not move a database whose own owner differs from its registry entry", async () => {
  await withFormerStore(async ({ former }) => {
    await closeOpenClawAgentDatabasesAsync();
    unregisterOpenClawAgentDatabase({ agentId: "scribe", path: former });
    registerOpenClawAgentDatabase({ agentId: "clerk", path: former });
    const cfg = config({ clerk: {} });
    expect(findFormerAgentDatabasePaths(cfg, { ...process.env })).toEqual([former]);
    await archive(cfg);
    expect(fs.existsSync(former)).toBe(true);
  });
});

it.each([
  ["cannot be parsed", "{ agents: { entries: "],
  [
    "is invalid",
    '{ gateway: { mode: "local" }, plugins: { enabled: false }, agents: { entries: 7 } }',
  ],
])("stops before archiving when the config %s (holds steady)", async (_label, broken) => {
  await withFormerStore(async ({ stateDir }) => {
    const kept = databaseAt(stateDir, "elsewhere");
    seedClaim({ databaseAgentId: "main", databasePath: kept, key: "agent:main:kept" });
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    fs.writeFileSync(path.join(stateDir, "openclaw.json"), broken);
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    await expect(
      runDoctorHealthFlow(runtime, { repair: true, nonInteractive: true }),
    ).rejects.toThrow();
    expect(fs.existsSync(archiveOf(stateDir, 1))).toBe(false);
    expect(fs.existsSync(kept)).toBe(true);
  });
});

it("reports why a former store was archived", async () => {
  await withFormerStore(async () => {
    const result = await archive(config({ scribe: {} }));
    expect(result.warnings).toEqual([]);
    expect(result.notices?.join("\n")).toContain(
      "are no longer shown: the database belongs to scribe but was in the folder of agent former",
    );
  });
});
