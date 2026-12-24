import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { observeSqliteReadSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as sessionDirs from "../../agents/session-dirs.js";
import { listGatewayAgentsBasic } from "../../gateway/agent-list.js";
import { readSessionGroupMembership } from "../../gateway/session-group-membership.read.js";
import * as nodeSqlite from "../../infra/node-sqlite.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../../infra/sqlite-database-admission.js";
import { reconstructAgentDeletionJournal } from "../../state/agent-deletion-journal-recovery.js";
import { publishAgentDeletionJournalStatus } from "../../state/agent-deletion-journal-status.js";
import { completeAgentDeletionJournalInDatabase } from "../../state/agent-deletion-journal.js";
import { assertNoOpenClawAgentDatabaseLeasesReadOnly } from "../../state/openclaw-agent-db-lease-inspection.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { invalidateRegisteredAgentDatabasesMemo } from "../../state/openclaw-agent-db-registry-listing.js";
import { unregisterOpenClawAgentDatabase } from "../../state/openclaw-agent-db-registry.js";
import {
  closeOpenClawAgentDatabasesForTest,
  closeOpenClawAgentDatabasesAsync,
  getOpenClawAgentDatabaseIfOpen,
  isOpenClawAgentDatabaseOpen,
  listOpenClawRegisteredAgentDatabases,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
  type OpenClawAgentDatabaseOptions,
} from "../../state/openclaw-agent-db.js";
import { assertOpenClawDatabasesReady } from "../../state/openclaw-database-preflight.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  prepareOpenClawStateDatabaseSchema,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import { beginAgentDeletionJournal } from "../../test-utils/agent-deletion-journal.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { loadCombinedSessionStoreForGatewayCore } from "./combined-store-gateway.native.js";
import * as legacyMainMigration from "./legacy-main-session-migration.js";
import {
  databasePath,
  readClaim,
  seedClaim,
} from "./legacy-main-session-migration.test-support.js";
import { replaceSessionEntry } from "./session-accessor.js";
import { withSqliteCanonicalValidationWorker } from "./session-accessor.sqlite-reclamation-worker.js";
import {
  readCanonicalSessionMainKey,
  setCanonicalSqliteSessionMainKey,
} from "./session-canonical-key.js";
import { certifySessionCanonicalValidationPending } from "./session-canonical-validation-readiness.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";
import { reconcileSessionTranscriptIndexes } from "./session-transcript-reconcile.js";
import { runSessionStartupMigration } from "./startup-migration-runtime.js";
import * as sessionTargets from "./targets.js";
import { resolveAllAgentSessionStoreTargetsSync } from "./targets.js";
import { pruneRegisteredAgentToolUsage } from "./tool-usage.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const logger = () => ({ info: vi.fn(), warn: vi.fn() });
const mainConfig = (): OpenClawConfig => ({ agents: { entries: { main: {} } } });

it("starts with a retained schema-41 agent without touching its database", async () => {
  const { stateDir, env, options } = fixture("openclaw-held-old-startup-");
  const cfg = mainConfig();
  openOpenClawAgentDatabase(options);
  const retained = openOpenClawAgentDatabase({ agentId: "retired", env });
  const { writeAcpSessionMetaForMigration } = await import("../../acp/runtime/session-meta.js");
  writeAcpSessionMetaForMigration({
    env,
    sessionKey: "agent:retired:acp:historical",
    lifecycleRevision: "retained-revision",
    meta: {
      backend: "fixture",
      agent: "retired",
      runtimeSessionName: "retained",
      mode: "persistent",
      state: "idle",
      lastActivityAt: 1,
    },
    now: () => 1,
  });
  await closeAgents(stateDir);
  const deletion = beginAgentDeletionJournal(
    {
      agentId: "retired",
      operationId: randomUUID(),
      agentDir: path.dirname(retained.path),
      sessionsDir: path.join(stateDir, "agents", "retired", "sessions"),
      workspaceDir: path.join(stateDir, "workspace-retired"),
      deleteFiles: false,
    },
    { env },
  );
  runOpenClawStateWriteTransaction(
    (database) => {
      completeAgentDeletionJournalInDatabase(database, "retired", deletion.operationId);
    },
    { env },
  );
  using old = nodeSqlite.openNodeSqliteDatabase(retained.path);
  old.exec(
    "DROP TABLE agent_tool_usage; PRAGMA user_version=41; UPDATE schema_meta SET schema_version=41",
  );
  old.close();
  revokeSqliteDatabaseAdmissionsForPath(retained.path);
  for (const agentId of ["claude", "codex", "visitors"]) {
    fs.mkdirSync(path.join(stateDir, "agents", agentId, "agent"), { recursive: true });
  }
  const bytes = fs.readFileSync(retained.path);
  const modified = fs.statSync(retained.path).mtimeMs;
  const handoffDatabase = vi.fn(async (_options: OpenClawAgentDatabaseOptions) => {});
  await assertOpenClawDatabasesReady({ env, operation: "gateway-startup", config: cfg });
  await runSessionStartupMigration({ cfg, env, log: logger(), handoffDatabase });
  expect(handoffDatabase.mock.calls.map(([database]) => database.agentId)).toEqual(["main"]);
  expect(readSessionGroupMembership(cfg, env).stores.map(({ agentId }) => agentId)).toEqual([
    "main",
  ]);
  await pruneRegisteredAgentToolUsage({ env, now: Date.now(), assertCurrent: () => {} });
  await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
    expect((await listGatewayAgentsBasic(cfg)).agents.map(({ id }) => id)).toEqual(["main"]);
  });
  expect(fs.readFileSync(retained.path)).toEqual(bytes);
  expect(fs.statSync(retained.path).mtimeMs).toBe(modified);
  for (const agentId of ["claude", "codex", "visitors"]) {
    expect(fs.readdirSync(path.join(stateDir, "agents", agentId, "agent"))).toEqual([]);
  }
});

it("starts with a registered database in a former agent directory", async () => {
  const { stateDir, env, options } = fixture("openclaw-former-directory-startup-");
  const cfg = mainConfig();
  openOpenClawAgentDatabase(options);
  const former = {
    databaseAgentId: "main",
    databasePath: databasePath(stateDir, "former"),
    key: "agent:main:retained",
  };
  await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
    seedClaim({ ...former, entry: { sessionId: "retained", updatedAt: 1 } });
  });
  const before = readClaim(former);
  await closeAgents(stateDir);
  const log = logger();
  const handoffDatabase = vi.fn(async (_options: OpenClawAgentDatabaseOptions) => {});

  await runSessionStartupMigration({ cfg, env, log, handoffDatabase });

  expect(handoffDatabase.mock.calls.map(([database]) => database.agentId)).toEqual(["main"]);
  expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining("maintenance failed"));
  expect(readClaim(former)).toEqual(before);
});

function fixture(prefix: string) {
  const stateDir = fs.realpathSync.native(tempDirs.make(prefix));
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  return { stateDir, env, options: { agentId: "main", env } };
}

async function closeAgents(stateDir: string) {
  await closeOpenClawAgentDatabasesAsync(stateDir);
  closeOpenClawAgentDatabasesForTest();
}

function expectMainKey(options: OpenClawAgentDatabaseOptions, value = "main") {
  expect(withOpenClawAgentDatabaseReadOnly(readCanonicalSessionMainKey, options)).toEqual({
    found: true,
    value,
  });
}

function disableLegacyMigration() {
  vi.spyOn(legacyMainMigration, "migrateLegacyMainSessionKeys").mockResolvedValue({
    armed: false,
    changes: [],
    complete: false,
    ledgerComplete: false,
    legacyAgentId: "main",
    mainKey: "main",
    outcomes: [{ kind: "not-armed" as const }],
    warnings: [],
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  clearRuntimeConfigSnapshot();
});

it.each(["cold", "preexisting"] as const)(
  "preserves the %s database lifetime for maintenance without a runtime handoff",
  async (lifetime) => {
    const { stateDir, env, options } = fixture("openclaw-startup-handle-lifetime-");
    const cfg = mainConfig();
    setRuntimeConfigSnapshot(cfg);
    const initial = openOpenClawAgentDatabase(options);
    await replaceSessionEntry(
      { ...options, sessionKey: "agent:main:retained" },
      { sessionId: "retained-session", updatedAt: 1 },
    );
    setCanonicalSqliteSessionMainKey(initial, "previous");
    if (lifetime === "cold") {
      await closeAgents(stateDir);
    }

    const statements = observeSqliteReadSql(nodeSqlite.requireNodeSqlite().StatementSync.prototype);
    try {
      await runSessionStartupMigration({ cfg, env, log: logger() });
    } finally {
      statements.restore();
    }
    if (lifetime === "preexisting") {
      expect(
        statements.queries.filter((sql) =>
          /select "main_key"(?:, "canonical_ready")? from "session_key_contract"/iu.test(sql),
        ),
      ).toEqual([]);
    }

    expectMainKey(options);
    expect(isOpenClawAgentDatabaseOpen(initial.path)).toBe(lifetime === "preexisting");
    if (lifetime === "preexisting") {
      expect(getOpenClawAgentDatabaseIfOpen(options)).toBe(initial);
    } else {
      await expect(assertNoOpenClawAgentDatabaseLeasesReadOnly({ env })).resolves.toBeUndefined();
    }
  },
);

it("reads the cold certified startup contract without scanning session entries on the Gateway thread", async () => {
  const { stateDir, env, options } = fixture("openclaw-startup-certified-counts-");
  const cfg = mainConfig();
  setRuntimeConfigSnapshot(cfg);
  await replaceSessionEntry(
    { ...options, sessionKey: "agent:main:retained" },
    { sessionId: "retained-session", updatedAt: 1 },
  );
  await withSqliteCanonicalValidationWorker((withWorker) =>
    certifySessionCanonicalValidationPending(options, withWorker),
  );
  await closeAgents(stateDir);

  const statements = observeSqliteReadSql(nodeSqlite.requireNodeSqlite().StatementSync.prototype);
  try {
    await runSessionStartupMigration({ cfg, env, log: logger() });
    const readsFrom = (table: string) =>
      statements.queries.filter((sql) =>
        new RegExp(`^select\\b[\\s\\S]+ from "${table}"`, "iu").test(sql),
      ).length;
    expect({
      contractReads: readsFrom("session_key_contract"),
      sessionInventoryReads: readsFrom("session_nodes"),
    }).toEqual({ contractReads: 1, sessionInventoryReads: 0 });
  } finally {
    statements.restore();
  }
  expectMainKey(options);
  await expect(assertNoOpenClawAgentDatabaseLeasesReadOnly({ env })).resolves.toBeUndefined();
});

it("does not create a missing configured agent database during startup maintenance", async () => {
  const root = fs.realpathSync.native(tempDirs.make("openclaw-startup-missing-agent-db-"));
  const stateDir = path.join(root, "state");
  const storePath = path.join(stateDir, "agents", "idle", "sessions", "sessions.json");
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const cfg: OpenClawConfig = {
    agents: { entries: { idle: {} } },
    session: { store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
  };
  const sqlitePath = resolveSqliteTargetFromSessionStorePath(storePath, {
    agentId: "idle",
    env,
  }).path;

  disableLegacyMigration();
  vi.spyOn(sessionTargets, "resolveAllAgentSessionStoreTargetsSync").mockReturnValue([
    { agentId: "idle", storePath },
  ]);
  await runSessionStartupMigration({ cfg, env, log: logger() });

  expect(fs.existsSync(sqlitePath)).toBe(false);
});

it.each([false, true])(
  "observes in-process deletion on the next startup and preserves surviving stores (cleanup completed: %s)",
  async (cleanupCompleted) => {
    const { stateDir, env } = fixture("openclaw-startup-deleted-agent-");
    const sharedPath = path.join(stateDir, "shared.sqlite");
    const cfg: OpenClawConfig = {
      agents: { ownership: "explicit", entries: { alpha: {} } },
      session: { store: sharedPath },
    };
    const survivorOptions = { agentId: "alpha", env, path: sharedPath };
    openOpenClawAgentDatabase(survivorOptions);
    const deletedOptions = { agentId: "ops", env };
    const deleted = openOpenClawAgentDatabase(deletedOptions);
    for (const agentId of ["alpha", "ops"]) {
      await replaceSessionEntry(
        { agentId, env, storePath: sharedPath, sessionKey: `agent:${agentId}:shared` },
        { sessionId: `${agentId}-shared`, updatedAt: 1 },
      );
    }
    await runSessionStartupMigration({ cfg, env, log: logger() });
    runOpenClawAgentWriteTransaction(
      (database) => setCanonicalSqliteSessionMainKey(database, "previous"),
      survivorOptions,
    );
    runOpenClawAgentWriteTransaction(
      (database) => setCanonicalSqliteSessionMainKey(database, "previous"),
      deletedOptions,
    );
    await closeAgents(stateDir);
    const deletion = beginAgentDeletionJournal(
      {
        agentId: "ops",
        operationId: randomUUID(),
        agentDir: path.dirname(deleted.path),
        sessionsDir: path.join(stateDir, "agents", "ops", "sessions"),
        workspaceDir: path.join(stateDir, "workspace-ops"),
        deleteFiles: false,
      },
      { env },
    );
    if (cleanupCompleted) {
      runOpenClawStateWriteTransaction(
        (database) => completeAgentDeletionJournalInDatabase(database, "ops", deletion.operationId),
        { env },
      );
    }
    expect(resolveAllAgentSessionStoreTargetsSync(cfg, { env })).toContainEqual(
      expect.objectContaining({ agentId: "ops" }),
    );
    const log = logger();
    const handoffDatabase = vi.fn(async (options: OpenClawAgentDatabaseOptions) => {
      await reconcileSessionTranscriptIndexes(options);
    });
    const retainedBytes = fs.readFileSync(deleted.path);

    await runSessionStartupMigration({ cfg, env, log, handoffDatabase });

    expect(fs.readFileSync(deleted.path)).toEqual(retainedBytes);
    expect(handoffDatabase).toHaveBeenCalledExactlyOnceWith(survivorOptions);
    expectMainKey(survivorOptions);
    expectMainKey(deletedOptions, "previous");
    expect(isOpenClawAgentDatabaseOpen(deleted.path)).toBe(false);
    expect(() => openOpenClawAgentDatabase(deletedOptions)).toThrow("agent ops is deleted");
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("skipping held agent database"));
  },
);

it.each(["missing", "receipt-held", "malformed-receipt", "malformed-journal"])(
  "prepares and projects ordinary stores with %s deletion history",
  async (history) => {
    const stateDir = fs.realpathSync.native(tempDirs.make("openclaw-startup-recovery-hold-"));
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      const env = { ...process.env };
      const options = ["main", "active"].map((agentId) => {
        const database = openOpenClawAgentDatabase({ agentId, env });
        setCanonicalSqliteSessionMainKey(database, "previous");
        return { agentId, env, path: database.path };
      });
      for (const { agentId, path: storePath } of options) {
        await replaceSessionEntry(
          { agentId, env, storePath, sessionKey: `agent:${agentId}:session` },
          { sessionId: `${agentId}-session`, updatedAt: 1 },
        );
      }
      await closeAgents(stateDir);
      for (const { path: pathname } of options) {
        revokeSqliteDatabaseAdmissionsForPath(pathname);
      }
      runOpenClawStateWriteTransaction(
        (database) => {
          database.db.exec("DROP TABLE agent_deletion_journal");
          if (history !== "missing") {
            reconstructAgentDeletionJournal(
              database,
              options.filter(({ agentId }) => agentId === "main"),
            );
            if (history === "malformed-journal") {
              database.db
                .prepare(
                  "INSERT INTO agent_deletion_journal (agent_id, agent_dir, workspace_dir, sessions_dir, database_paths_json, created_at, cleanup_completed, delete_files) VALUES (?, ?, ?, ?, ?, 1, 1, 0)",
                )
                .run("archived", stateDir, stateDir, stateDir, "{");
              publishAgentDeletionJournalStatus(database.db, "archived", "complete");
            }
            if (history === "malformed-receipt") {
              database.db.exec(
                "UPDATE migration_sources SET report_json = '{}' WHERE source_key = 'agent-deletion-journal-reconstruction'",
              );
            }
          }
        },
        { env },
      );
      const cfg: OpenClawConfig = { agents: { entries: { main: {}, active: {} } } };
      const mainHeld = history === "receipt-held" || history === "malformed-journal";
      const activeOptions = options.filter(({ agentId }) => !mainHeld || agentId !== "main");
      const log = logger();
      const handoffDatabase = vi.fn(async (_options: OpenClawAgentDatabaseOptions) => {});
      const maintenance = vi.spyOn(
        await import("./session-canonical-key.js"),
        "setCanonicalSqliteSessionMainKey",
      );
      const certification = vi.spyOn(
        await import("./session-canonical-validation-readiness.js"),
        "certifySessionCanonicalValidationPending",
      );
      try {
        for (const operation of ["gateway-startup", "gateway-restart"] as const) {
          const onAgentInspection = vi.fn();
          await assertOpenClawDatabasesReady({ env, operation, config: cfg, onAgentInspection });
          expect(onAgentInspection).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ schemaInspectionCount: activeOptions.length }),
          );
        }
        await runSessionStartupMigration({ cfg, env, log, handoffDatabase });

        expect(maintenance).toHaveBeenCalledTimes(activeOptions.length);
        expect(certification.mock.calls.map(([scope]) => scope.agentId).toSorted()).toEqual(
          activeOptions.map(({ agentId }) => agentId).toSorted(),
        );
        expect(handoffDatabase.mock.calls.map(([scope]) => scope)).toEqual(
          expect.arrayContaining(activeOptions),
        );
        expect(handoffDatabase).toHaveBeenCalledTimes(activeOptions.length);
        for (const scope of activeOptions) {
          expectMainKey(scope);
          expect(isOpenClawAgentDatabaseOpen(scope.path)).toBe(true);
        }
        const { store } = loadCombinedSessionStoreForGatewayCore(cfg, {
          configuredAgentsOnly: true,
        });
        expect(store["agent:main:session"]?.sessionId).toBe(mainHeld ? undefined : "main-session");
        expect(store["agent:active:session"]?.sessionId).toBe("active-session");
        expect((await listGatewayAgentsBasic(cfg)).agents.map(({ id }) => id).toSorted()).toEqual(
          activeOptions.map(({ agentId }) => agentId).toSorted(),
        );
        expect(log.warn).not.toHaveBeenCalled();
        if (mainHeld) {
          expect(log.info).toHaveBeenCalledWith(expect.stringContaining("skipping held"));
        } else {
          expect(log.info).not.toHaveBeenCalledWith(expect.stringContaining("skipping held"));
        }
      } finally {
        maintenance.mockRestore();
        certification.mockRestore();
      }
    });
  },
);

it("re-registers durable lineage children before configured-only runtime reads", async () => {
  const root = fs.realpathSync.native(tempDirs.make("openclaw-startup-registry-recovery-"));
  const stateDir = path.join(root, "state");
  await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
    const env = { ...process.env };
    const storeTemplate = path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json");
    const cfg: OpenClawConfig = {
      agents: { entries: { ops: {} } },
      session: { store: storeTemplate },
    };
    const mainKey = "agent:ops:main";
    const childKey = "agent:codex:subagent:upgrade-child";
    const storePathFor = (agentId: string) => storeTemplate.replace("{agentId}", agentId);

    await replaceSessionEntry(
      { agentId: "ops", env, sessionKey: mainKey, storePath: storePathFor("ops") },
      { sessionId: "session-ops", updatedAt: 20 },
    );
    await replaceSessionEntry(
      { agentId: "codex", env, sessionKey: childKey, storePath: storePathFor("codex") },
      { sessionId: "session-codex", spawnedBy: mainKey, updatedAt: 30 },
    );
    await replaceSessionEntry(
      {
        agentId: "local",
        env,
        sessionKey: "agent:local:main",
        storePath: storePathFor("local"),
      },
      { sessionId: "session-local", updatedAt: 10 },
    );

    const childDatabasePath = resolveSqliteTargetFromSessionStorePath(storePathFor("codex"), {
      agentId: "codex",
      env,
    }).path;
    await closeAgents(stateDir);
    await closeOpenClawStateDatabaseAsync();
    unregisterOpenClawAgentDatabase({ agentId: "codex", env, path: childDatabasePath });

    expect(fs.existsSync(childDatabasePath)).toBe(true);
    expect(
      listOpenClawRegisteredAgentDatabases({ env }).some(
        (entry) => entry.agentId === "codex" && entry.path === childDatabasePath,
      ),
    ).toBe(false);

    disableLegacyMigration();
    await runSessionStartupMigration({ cfg, env, log: logger() });

    expect(listOpenClawRegisteredAgentDatabases({ env })).toContainEqual(
      expect.objectContaining({ agentId: "codex", path: childDatabasePath }),
    );

    const enumerateAgentDirs = vi.spyOn(sessionDirs, "resolveAgentSessionDirsFromAgentsDirSync");
    try {
      const store = loadCombinedSessionStoreForGatewayCore(cfg, {
        configuredAgentsOnly: true,
      }).store;
      expect(store[mainKey]?.sessionId).toBe("session-ops");
      expect(store[childKey]?.sessionId).toBe("session-codex");
      expect(store["agent:local:main"]).toBeUndefined();
      expect(enumerateAgentDirs).not.toHaveBeenCalled();
    } finally {
      enumerateAgentDirs.mockRestore();
    }
  });
});

it("keeps copied state directories self-contained for combined gateway reads", async () => {
  const root = fs.realpathSync.native(tempDirs.make("openclaw-copied-state-registry-"));
  const sourceStateDir = path.join(root, "source");
  fs.mkdirSync(sourceStateDir);
  const canonicalSourceStateDir = fs.realpathSync.native(sourceStateDir);
  const copiedStateDir = path.join(root, "copy");
  const cfg = mainConfig();
  const sessionKey = "agent:main:copied-state";

  await withEnvAsync({ OPENCLAW_STATE_DIR: canonicalSourceStateDir }, async () => {
    const env = { ...process.env };
    setRuntimeConfigSnapshot(cfg);
    await replaceSessionEntry(
      { agentId: "main", env, sessionKey },
      { sessionId: "copied-session", updatedAt: 1 },
    );
    await closeAgents(canonicalSourceStateDir);
    closeOpenClawStateDatabaseForTest();
    invalidateRegisteredAgentDatabasesMemo({ env });
  });

  fs.cpSync(canonicalSourceStateDir, copiedStateDir, { recursive: true });
  const canonicalCopiedStateDir = fs.realpathSync.native(copiedStateDir);
  await withEnvAsync({ OPENCLAW_STATE_DIR: canonicalCopiedStateDir }, async () => {
    const env = { ...process.env };
    expect((await prepareOpenClawStateDatabaseSchema({ env })).warnings).toEqual([]);
    const combined = loadCombinedSessionStoreForGatewayCore(cfg, {
      configuredAgentsOnly: true,
    });

    expect(combined.store[sessionKey]?.sessionId).toBe("copied-session");
    expect(Object.keys(combined.store).filter((key) => key === sessionKey)).toHaveLength(1);
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    invalidateRegisteredAgentDatabasesMemo({ env });
  });
});

it("keeps the event loop responsive while repairing a cold main-key startup contract", async () => {
  const { env, options } = fixture("openclaw-startup-admission-");
  const cfg: OpenClawConfig = {
    agents: { entries: { main: {} } },
    session: {},
  };
  const initial = openOpenClawAgentDatabase(options);
  setCanonicalSqliteSessionMainKey(initial, "previous");
  closeOpenClawAgentDatabasesForTest();
  revokeSqliteDatabaseAdmissionsForPath(initial.path);
  const originalOpen = nodeSqlite.openNodeSqliteDatabase;
  let yielded = false;
  let tick: ReturnType<typeof setImmediate> | undefined;
  const open = vi
    .spyOn(nodeSqlite, "openNodeSqliteDatabase")
    .mockImplementation((location, behavior) => {
      const database = originalOpen(location, behavior);
      if (location === initial.path && behavior?.readOnly !== true) {
        tick = setImmediate(() => {
          yielded = true;
          cfg.session!.mainKey = "later";
        });
      }
      return database;
    });
  const log = logger();
  try {
    await runSessionStartupMigration({ cfg, env, log });
    expect(log.warn).not.toHaveBeenCalled();
    expect(yielded).toBe(true);
    expectMainKey(options);
    expect(listOpenClawRegisteredAgentDatabases({ env })).toContainEqual(
      expect.objectContaining({ agentId: "main", path: initial.path }),
    );
    expect(isOpenClawAgentDatabaseOpen(initial.path)).toBe(false);
  } finally {
    if (tick) {
      clearImmediate(tick);
    }
    open.mockRestore();
  }
});
