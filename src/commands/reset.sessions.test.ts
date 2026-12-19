import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { readPersistedAuthProfileStoreRaw } from "../agents/auth-profiles/sqlite.js";
import { resolveSessionArtifactDirectory } from "../config/sessions/paths.js";
import {
  loadSessionEntry,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.sqlite-entry.js";
import { loadTranscriptEventsSync } from "../config/sessions/session-accessor.sqlite-read.js";
import { getSessionKysely } from "../config/sessions/session-accessor.sqlite-scope.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { resolveSessionColdArchivePath } from "../config/sessions/session-cold-storage-codec.js";
import { readSessionColdTranscript } from "../config/sessions/session-cold-storage-state.js";
import { runSessionColdStorageMaintenance } from "../config/sessions/session-cold-storage.js";
import {
  listSessionTranscriptArchivesReadOnly,
  listSessionTranscriptInstances,
} from "../config/sessions/session-history-read.js";
import { waitForSessionTranscriptIndexReconcile } from "../config/sessions/session-transcript-reconcile.js";
import { listDirectoryTreeStrict } from "../infra/directory-walk.js";
import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import { createNonExitingRuntime } from "../runtime.js";
import { assertOpenClawAgentCurrentRuntimeSchema } from "../state/openclaw-agent-db-schema-helpers.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { handleReset } from "./onboard-helpers.js";
import { resetCommand } from "./reset.js";

vi.mock("../daemon/service.js", () => ({
  resolveGatewayService: () => ({ isLoaded: async () => false }),
}));

function silentRuntime() {
  const runtime = { ...createNonExitingRuntime(), log: vi.fn(), error: vi.fn() };
  return { runtime, log: runtime.log, error: runtime.error };
}

function sha256(bytes: string | Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function expectFileText(filename: string, contents: string) {
  return expect(fs.readFile(filename, "utf8")).resolves.toBe(contents);
}

async function expectMissing(...filenames: string[]) {
  for (const filename of filenames) {
    await expect(fs.access(filename)).rejects.toMatchObject({ code: "ENOENT" });
  }
}

function sessionScope(state: OpenClawTestState, agentId = "main", storePath?: string) {
  return {
    agentId,
    sessionKey: `agent:${agentId}:chat`,
    storePath: storePath ?? path.join(state.agentDir(agentId), "openclaw-agent.sqlite"),
  };
}

async function seedTranscript(
  scope: ReturnType<typeof sessionScope>,
  sessionId: string,
  events: Parameters<typeof replaceTranscriptEvents>[1] = [],
) {
  await replaceSessionEntry(scope, { sessionId, updatedAt: Date.now() });
  await replaceTranscriptEvents({ ...scope, sessionId }, [
    { type: "session", id: sessionId, version: 3 },
    ...events,
  ]);
}

function writeSessions(
  options: Parameters<typeof runOpenClawAgentWriteTransaction>[1],
  build: (db: ReturnType<typeof getSessionKysely>) => Parameters<typeof executeSqliteQuerySync>[1],
) {
  runOpenClawAgentWriteTransaction(({ db }) => {
    executeSqliteQuerySync(db, build(getSessionKysely(db)));
  }, options);
}

function reset(runtime: Parameters<typeof resetCommand>[0], dryRun = false, allowPartial = false) {
  return resetCommand(runtime, {
    scope: "config+creds+sessions",
    yes: true,
    nonInteractive: true,
    dryRun,
    allowPartial,
  });
}

function snapshotDatabase(filename: string) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    const schema = db
      .prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name")
      .all();
    const tables = schema
      .filter((row) => row.type === "table")
      .map(({ name }) => {
        if (typeof name !== "string") {
          throw new Error("Expected a SQLite table name");
        }
        const rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all();
        return { name, rows: rows.map((row) => sha256(JSON.stringify(row))).toSorted() };
      });
    return { schema, tables };
  } finally {
    db.close();
  }
}

async function snapshotFiles(root: string) {
  const entries = (await listDirectoryTreeStrict(root)).map((walkEntry) => walkEntry.dirent);
  return await Promise.all(
    entries
      .filter((entry) => entry.isFile() && !/\.sqlite-(?:wal|shm)$/.test(entry.name))
      .map((entry) => path.join(entry.parentPath, entry.name))
      .toSorted((left, right) => left.localeCompare(right))
      .map(async (filename) => ({
        filename,
        value: filename.endsWith(".sqlite")
          ? snapshotDatabase(filename)
          : sha256(await fs.readFile(filename)),
      })),
  );
}

function archiveRow(kind: "published" | "pending") {
  const sessionId = `${kind}-archive-only`;
  const bytes = Buffer.from(JSON.stringify({ type: "session", id: sessionId }));
  return {
    session_id: sessionId,
    generation: kind,
    session_key: `agent:main:${kind}`,
    reason: "deleted" as const,
    encoding: "identity" as const,
    archive_blob: bytes,
    archive_sha256: sha256(bytes),
    archive_name: `${sessionId}.jsonl.deleted.2026-01-01T00-00-00.000Z`,
    created_at: 1,
    published_at: kind === "published" ? 1 : null,
  };
}

it("keeps workspace files and sessions when config-only reset points at the state directory", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const note = await state.writeText("workspace/handoff.md", "keep this");
    const scope = sessionScope(state);
    const entry = { sessionId: "work", updatedAt: Date.now() };
    await replaceSessionEntry(scope, entry);
    await closeOpenClawAgentDatabaseByPathAsync(scope.storePath, scope.agentId);
    await withEnvAsync({ OPENCLAW_CONFIG_PATH: state.stateDir }, async () => {
      for (const dryRun of [true, false]) {
        const { runtime, error } = silentRuntime();
        await expect(
          resetCommand(runtime, { scope: "config", yes: true, nonInteractive: true, dryRun }),
        ).rejects.toMatchObject({ name: "ExitError", code: 1 });
        expect(error).toHaveBeenCalledWith(expect.stringContaining("OPENCLAW_CONFIG_PATH"));
      }
    });
    await expectFileText(note, "keep this");
    expect(loadSessionEntry(scope)).toMatchObject(entry);
  }));

describe("reset canonical sessions", () => {
  it.each(["sessions", "newer-state"] as const)(
    "previews the config-selected state for %s without publishing its environment",
    (kind) =>
      withOpenClawTestState({ layout: "split", scenario: "minimal" }, async (state) => {
        const selectedState = state.path("selected-state");
        const defaultState = path.join(state.home, ".openclaw");
        const selectedStore = path.join(
          selectedState,
          "agents",
          "main",
          "agent",
          "openclaw-agent.sqlite",
        );
        const defaultStore = path.join(
          defaultState,
          "agents",
          "main",
          "agent",
          "openclaw-agent.sqlite",
        );
        for (const [stateDir, storePath, sessionId] of [
          [selectedState, selectedStore, "selected-preview"],
          [defaultState, defaultStore, "default-decoy"],
        ] as const) {
          await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
            await seedTranscript(sessionScope(state, "main", storePath), sessionId);
            await closeOpenClawAgentDatabaseByPathAsync(storePath, "main");
          });
        }
        const stateDatabase = path.join(selectedState, "state", "openclaw.sqlite");
        if (kind === "newer-state") {
          await fs.mkdir(path.dirname(stateDatabase), { recursive: true });
          using db = new DatabaseSync(stateDatabase);
          db.exec("PRAGMA user_version = 9999");
        }
        await state.writeConfig({
          env: { vars: { OPENCLAW_STATE_DIR: selectedState } },
          agents: { ownership: "explicit", entries: { main: { workspace: state.workspaceDir } } },
        });
        const before = await snapshotFiles(state.root);
        const { runtime, log, error } = silentRuntime();

        await withEnvAsync({ OPENCLAW_STATE_DIR: undefined }, async () => {
          await reset(runtime, true);
          expect(process.env.OPENCLAW_STATE_DIR).toBeUndefined();
        });

        const output = log.mock.calls.flat().join("\n");
        expect(error).not.toHaveBeenCalled();
        expect(output).not.toContain(path.relative(state.home, defaultStore));
        if (kind === "sessions") {
          expect(output).toContain(selectedStore);
          expect(output).toContain("agent:main:chat");
        } else {
          expect(output).toContain(`Skipping ${stateDatabase} (schema 9999;`);
          expect(output).toContain("[dry-run] Partial reset only; nothing was removed.");
          expect(output).not.toContain("remove session history");
        }
        expect(await snapshotFiles(state.root)).toEqual(before);
      }),
  );

  it.each(["default", "custom"])(
    "previews and removes %s session history while preserving unrelated state",
    (store) =>
      withOpenClawTestState({ layout: "split", scenario: "minimal" }, async (state) => {
        const mainStore =
          store === "custom"
            ? state.path("custom", "sessions.sqlite")
            : sessionScope(state).storePath;
        const config = {
          agents: { entries: { main: { workspace: state.workspaceDir } } },
          session: { store: mainStore },
        };
        await state.writeConfig(config);
        const workspaceFile = path.join(state.workspaceDir, "notes.md");
        await fs.writeFile(workspaceFile, "keep my workspace");
        const main = sessionScope(state, "main", mainStore);
        const scopes = [main, sessionScope(state, "retired")];
        const options = { agentId: "main", path: mainStore };
        for (const scope of scopes) {
          const question = {
            type: "message",
            id: "q",
            parentId: null,
            message: { role: "user", content: "keep" },
          };
          await seedTranscript(scope, `${scope.agentId}-session`, [question]);
          await waitForSessionTranscriptIndexReconcile({
            agentId: scope.agentId,
            path: scope.storePath,
          });
        }
        if (store === "default") {
          await seedTranscript(main, "embedded-session");
        }
        await seedTranscript(main, "current-session");
        await waitForSessionTranscriptIndexReconcile(options);
        let coldPath: string | undefined;
        let embeddedColdPath: string | undefined;
        if (store === "default") {
          writeSessions(options, (db) =>
            db
              .updateTable("session_windows")
              .set({ updated_at: 1, transcript_updated_at: 1 })
              .where("session_id", "in", ["main-session", "embedded-session"]),
          );
          await expect(
            runSessionColdStorageMaintenance({
              config: {
                ...config,
                session: {
                  ...config.session,
                  maintenance: { coldStorage: { enabled: true, afterDays: 30 } },
                },
              },
            }),
          ).resolves.toMatchObject({ archivedTranscripts: 2 });
          const database = openOpenClawAgentDatabase(options);
          const [cold, embedded] = ["main-session", "embedded-session"].map((id) =>
            readSessionColdTranscript(database.db, id),
          );
          expect([cold, embedded]).toMatchObject([{ storage: "file" }, { storage: "file" }]);
          coldPath = resolveSessionColdArchivePath(mainStore, cold!.archive_name);
          embeddedColdPath = resolveSessionColdArchivePath(mainStore, embedded!.archive_name);
          const embeddedBytes = await fs.readFile(embeddedColdPath);
          writeSessions(options, (db) =>
            db
              .updateTable("session_transcript_cold_archives")
              .set({ storage: "sqlite", archive_blob: embeddedBytes })
              .where("session_id", "=", "embedded-session"),
          );
          await fs.writeFile(embeddedColdPath, "unrelated file beside a restored backup");
        }
        const archiveDirectory = resolveSessionArtifactDirectory(mainStore);
        const archives = [archiveRow("published"), archiveRow("pending")];
        writeSessions(options, (db) =>
          db.insertInto("session_transcript_archives").values(archives),
        );
        const publishedPath = path.join(archiveDirectory, archives[0]!.archive_name);
        await fs.writeFile(publishedPath, archives[0]!.archive_blob);
        const unrelatedPath = path.join(
          archiveDirectory,
          "unrelated.jsonl.deleted.2026-01-01T00-00-00.000Z",
        );
        await fs.writeFile(unrelatedPath, "another store owns this file");
        await state.writeAuthProfiles({
          version: 1,
          profiles: { test: { type: "api_key", provider: "test", key: "synthetic" } },
        });
        const authBefore = readPersistedAuthProfileStoreRaw(state.agentDir());
        for (const scope of [...scopes, sessionScope(state)]) {
          await closeOpenClawAgentDatabaseByPathAsync(scope.storePath, scope.agentId);
        }
        const databaseIdentities = await Promise.all(
          scopes.map(async (scope) => {
            const { dev, ino } = await fs.stat(scope.storePath);
            return { scope, identity: { dev, ino } };
          }),
        );
        const before = await snapshotFiles(state.root);
        const { runtime, log, error } = silentRuntime();

        await reset(runtime, true);

        expect(await snapshotFiles(state.root)).toEqual(before);
        const preview = log.mock.calls.flat().join("\n");
        for (const scope of scopes) {
          expect(preview).toContain(scope.storePath);
          expect(preview).toContain(scope.sessionKey);
        }
        expect(preview).toContain(publishedPath);
        if (coldPath) {
          expect(preview).toContain(coldPath);
        }
        if (embeddedColdPath) {
          expect(preview).not.toContain(embeddedColdPath);
        }
        expect(preview).toContain(`${coldPath ? 4 : 2} retained archives`);
        expect(preview).not.toContain(unrelatedPath);

        await reset(runtime);
        await state.writeConfig(config);

        expect(error).not.toHaveBeenCalled();
        for (const { scope, identity } of databaseIdentities) {
          await expect(fs.stat(scope.storePath)).resolves.toMatchObject(identity);
          expect(loadSessionEntry(scope)).toBeUndefined();
          expect(listSessionTranscriptInstances(scope)).toEqual([]);
          expect(
            loadTranscriptEventsSync({ ...scope, sessionId: `${scope.agentId}-session` }),
          ).toEqual([]);
        }
        expect(loadTranscriptEventsSync({ ...main, sessionId: "current-session" })).toEqual([]);
        expect(
          listSessionTranscriptArchivesReadOnly({
            ...main,
            sessionIds: archives.map((archive) => archive.session_id),
          }),
        ).toEqual([]);
        await expectMissing(publishedPath, ...(coldPath ? [coldPath] : []));
        if (embeddedColdPath) {
          expect(
            readSessionColdTranscript(openOpenClawAgentDatabase(options).db, "embedded-session"),
          ).toBeUndefined();
          await expectFileText(embeddedColdPath, "unrelated file beside a restored backup");
        }
        expect(readPersistedAuthProfileStoreRaw(state.agentDir())).toEqual(authBefore);
        await expectFileText(workspaceFile, "keep my workspace");
        await expectFileText(unrelatedPath, "another store owns this file");
      }),
  );

  it("previews and resets a pre-archive store during onboarding with config and credentials absent", () =>
    withOpenClawTestState({ layout: "split" }, async (state) => {
      const scope = sessionScope(state);
      await replaceSessionEntry(scope, { sessionId: "onboard-session", updatedAt: Date.now() });
      const options = { agentId: "main", path: scope.storePath };
      const database = openOpenClawAgentDatabase(options);
      database.db.exec("DROP TABLE session_transcript_archives");
      assertOpenClawAgentCurrentRuntimeSchema(requireNativeSqliteDatabase(database.db), {
        agentId: "main",
        pathname: scope.storePath,
      });
      await closeOpenClawAgentDatabaseByPathAsync(scope.storePath, "main");
      const before = await snapshotFiles(state.root);
      const { runtime } = silentRuntime();

      await reset(runtime, true);
      expect(await snapshotFiles(state.root)).toEqual(before);
      await handleReset("config+creds+sessions", state.workspaceDir, runtime);

      expect(loadSessionEntry(scope)).toBeUndefined();
      await fs.access(scope.storePath);
      await fs.access(state.workspaceDir);
    }));

  it.each(["config", "credentials"] as const)(
    "reports failed %s removal but removes the other path",
    (failedRemoval) =>
      withOpenClawTestState({ layout: "split", scenario: "minimal" }, async (state) => {
        const credentials = await state.writeText("credentials/fixture", "synthetic");
        const paths = { config: state.configPath, credentials: path.dirname(credentials) };
        const removed = failedRemoval === "config" ? paths.credentials : paths.config;
        const method = failedRemoval === "config" ? "unlink" : "rm";
        const remove = fs[method];
        const failure = vi
          .spyOn(fs, method)
          .mockImplementation((...[target, options]: Parameters<typeof fs.rm>) =>
            target === paths[failedRemoval]
              ? Promise.reject(new Error("fixture removal failure"))
              : remove(target, options),
          );
        const { runtime, log, error } = silentRuntime();

        try {
          await expect(reset(runtime)).rejects.toMatchObject({ name: "ExitError", code: 1 });
        } finally {
          failure.mockRestore();
        }
        expect(error).toHaveBeenCalledWith(expect.stringContaining("fixture removal failure"));
        expect(log.mock.calls.flat().join("\n")).not.toMatch(/^Next:/m);
        await fs.access(paths[failedRemoval]);
        await expectMissing(removed);
      }),
  );

  it.each(["state", "agent"] as const)(
    "keeps the newer %s database and requires consent before removing other data",
    (kind) =>
      withOpenClawTestState({ layout: "split", scenario: "minimal" }, async (state) => {
        const credentials = await state.writeText("credentials/fixture", "keep credentials");
        const config = await fs.readFile(state.configPath, "utf8");
        const databasePath =
          kind === "state"
            ? state.statePath("state", "openclaw.sqlite")
            : sessionScope(state).storePath;
        await fs.mkdir(path.dirname(databasePath), { recursive: true });
        {
          using db = new DatabaseSync(databasePath);
          db.exec("PRAGMA user_version = 9999");
        }
        const { runtime, error } = silentRuntime();

        await expect(reset(runtime)).rejects.toMatchObject({ name: "ExitError", code: 1 });

        expect(error).toHaveBeenCalledWith(expect.stringContaining("--allow-partial"));
        await expectFileText(state.configPath, config);
        await expectFileText(credentials, "keep credentials");

        const before = await fs.readFile(databasePath);
        await reset(runtime, false, true);
        await expectMissing(state.configPath, credentials);
        expect(await fs.readFile(databasePath)).toEqual(before);
      }),
  );

  it.each(["workspace", "active", "retired", "-wal", "-shm", "-journal"])(
    "refuses overlapping credentials before clearing any history: %s",
    (kind) =>
      withOpenClawTestState({ layout: "split", scenario: "minimal" }, async (state) => {
        const root = state.path("project");
        const workspace = path.join(root, "work");
        await fs.mkdir(workspace, { recursive: true });
        await state.writeConfig({
          agents: {
            entries: { main: { workspace: kind === "workspace" ? workspace : state.workspaceDir } },
          },
        });
        const main = sessionScope(state);
        const retired = sessionScope(state, "retired");
        for (const scope of [main, retired]) {
          await seedTranscript(scope, scope.agentId);
          await closeOpenClawAgentDatabaseByPathAsync(scope.storePath, scope.agentId);
        }
        const oauth =
          kind === "active"
            ? path.dirname(main.storePath)
            : kind === "retired"
              ? path.dirname(retired.storePath)
              : root;
        const marker = path.join(workspace, kind.startsWith("-") ? `old.sqlite${kind}` : "notes");
        await fs.writeFile(marker, "keep");
        const config = await fs.readFile(state.configPath, "utf8");
        await withEnvAsync({ OPENCLAW_OAUTH_DIR: oauth }, async () => {
          for (const dryRun of [true, false]) {
            const { runtime, error, log } = silentRuntime();
            await expect(reset(runtime, dryRun)).rejects.toMatchObject({
              name: "ExitError",
              code: 1,
            });
            expect(error).toHaveBeenCalledWith(expect.stringContaining("OPENCLAW_OAUTH_DIR"));
            expect(log.mock.calls.flat().join("\n")).not.toContain("remove session history");
            await expectFileText(marker, "keep");
            await expectFileText(state.configPath, config);
            for (const scope of [main, retired]) {
              expect(loadSessionEntry(scope)?.sessionId).toBe(scope.agentId);
            }
          }
        });
      }),
  );

  async function expectCredentialsConflict(credentials: string, allowPartial = false) {
    await withEnvAsync({ OPENCLAW_OAUTH_DIR: credentials }, async () => {
      for (const dryRun of [true, false]) {
        const { runtime, error, log } = silentRuntime();
        await expect(reset(runtime, dryRun, allowPartial)).rejects.toMatchObject({
          name: "ExitError",
          code: 1,
        });
        expect(error).toHaveBeenCalledWith(expect.stringContaining("OPENCLAW_OAUTH_DIR"));
        expect(log.mock.calls.flat().join("\n")).not.toMatch(/^Next:/m);
      }
    });
  }

  it.each(["workspace", "agent database", "retired agent database"] as const)(
    "rejects a credentials directory containing the %s before resetting anything",
    (retained) =>
      withOpenClawTestState({ layout: "split" }, async (state) => {
        const note = await state.writeText("project/workspace/handoff.md", "keep this");
        await state.writeConfig({ agents: { defaults: { workspace: path.dirname(note) } } });
        const config = await fs.readFile(state.configPath, "utf8");
        const scope = sessionScope(
          state,
          retained === "retired agent database" ? "retired" : "main",
        );
        const entry = { sessionId: "work", updatedAt: Date.now() };
        await replaceSessionEntry(scope, entry);
        await closeOpenClawAgentDatabaseByPathAsync(scope.storePath, scope.agentId);
        const credentials =
          retained === "workspace" ? state.statePath("project") : path.dirname(scope.storePath);
        await expectCredentialsConflict(credentials);
        await expectFileText(state.configPath, config);
        await expectFileText(note, "keep this");
        expect(loadSessionEntry(scope)).toMatchObject(entry);
      }),
  );

  it.each(["missing state", "newer state", "orphan WAL"] as const)(
    "keeps database files when ownership is unknown (%s)",
    (kind) =>
      withOpenClawTestState({ layout: "split", scenario: "minimal" }, async (state) => {
        const external = kind !== "orphan WAL";
        const file = external
          ? state.statePath("external", "retired", "sessions.sqlite")
          : await state.writeText("agents/retired/agent/openclaw-agent.sqlite-wal", "keep WAL");
        if (external) {
          await fs.mkdir(path.dirname(file), { recursive: true });
          using store = new DatabaseSync(file);
          store.exec("CREATE TABLE retained (id INTEGER PRIMARY KEY)");
        }
        const shared = state.statePath("state", "openclaw.sqlite");
        if (kind === "newer state") {
          await fs.mkdir(path.dirname(shared), { recursive: true });
          using db = new DatabaseSync(shared);
          db.exec("PRAGMA user_version = 9999");
        }
        const before = await fs.readFile(file);
        const credentials = external ? state.statePath("external") : path.dirname(file);
        if (kind === "missing state") {
          await expectMissing(shared);
        }
        await expectCredentialsConflict(credentials, kind === "newer state");
        await fs.access(state.configPath);
        expect(await fs.readFile(file)).toEqual(before);
      }),
  );

  it("removes a credentials symlink without following it into the workspace", () =>
    withOpenClawTestState({ layout: "split" }, async (state) => {
      const note = await state.writeText("workspace/handoff.md", "keep this");
      const workspace = path.dirname(note);
      await state.writeConfig({ agents: { defaults: { workspace } } });
      const credentials = state.statePath("credentials");
      await fs.symlink(workspace, credentials, "junction");
      const { runtime } = silentRuntime();

      await reset(runtime);

      await expectMissing(credentials, state.configPath);
      await expectFileText(note, "keep this");
    }));

  it("refuses to remove an OAuth directory that contains the active state lock", () =>
    withOpenClawTestState({ layout: "split", scenario: "minimal" }, async (state) => {
      const marker = await state.writeText("fixture", "keep state");
      const { runtime, error } = silentRuntime();
      await withEnvAsync({ OPENCLAW_OAUTH_DIR: state.stateDir }, async () => {
        await expect(reset(runtime)).rejects.toMatchObject({ name: "ExitError", code: 1 });
      });
      expect(error).toHaveBeenCalledWith(expect.stringContaining("contains an active state lock"));
      await expectFileText(marker, "keep state");
      await fs.access(state.configPath);
    }));

  it("preserves a colliding archive's history while resetting other agents and independent paths", () =>
    withOpenClawTestState({ layout: "split", scenario: "minimal" }, async (state) => {
      const scope = sessionScope(state);
      const entry = { sessionId: "current-session", updatedAt: Date.now() };
      await replaceSessionEntry(scope, entry);
      const otherScope = sessionScope(state, "retired");
      await replaceSessionEntry(otherScope, { sessionId: "other-session", updatedAt: Date.now() });
      const archive = archiveRow("pending");
      writeSessions({ agentId: "main", path: scope.storePath }, (db) =>
        db.insertInto("session_transcript_archives").values(archive),
      );
      const collisionPath = path.join(state.sessionsDir(), archive.archive_name);
      await fs.mkdir(state.sessionsDir(), { recursive: true });
      await fs.writeFile(collisionPath, "unrelated file prevented archive publication");
      const before = snapshotDatabase(scope.storePath);
      const credentialsPath = await state.writeText("credentials/fixture", "synthetic");
      const { runtime, log, error } = silentRuntime();

      await expect(reset(runtime)).rejects.toMatchObject({ name: "ExitError", code: 1 });

      expect(error).toHaveBeenCalledWith(
        expect.stringMatching(/archive.*ownership|ownership.*archive/i),
      );
      expect(error).toHaveBeenLastCalledWith(
        "Reset incomplete. Resolve the cleanup errors above, then retry reset.",
      );
      expect(log.mock.calls.flat().join("\n")).not.toMatch(/^Next:/m);
      expect(snapshotDatabase(scope.storePath)).toEqual(before);
      expect(loadSessionEntry(scope)).toMatchObject(entry);
      expect(loadSessionEntry(otherScope)).toBeUndefined();
      await expectFileText(collisionPath, "unrelated file prevented archive publication");
      await expectMissing(state.configPath, path.dirname(credentialsPath));
    }));
});
