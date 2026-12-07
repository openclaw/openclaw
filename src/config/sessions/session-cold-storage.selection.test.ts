import fs from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import {
  emptySqliteCounts,
  observeParentSqlite,
} from "../../../test/helpers/sqlite-parent-observer.js";
import {
  observeHostDataSql,
  trackSqliteStatementExecutions,
} from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { beginSessionEffect } from "../../sessions/session-controller.lifecycle.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import * as archiveWorkers from "./session-accessor.sqlite-archive.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { resolveSessionColdArchivePath } from "./session-cold-storage-codec.js";
import { selectSessionColdBatch } from "./session-cold-storage-selection.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "./session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  currentId,
  historicalId,
  maintenanceConfig,
  setTranscriptActivity,
} from "./session-cold-storage.test-support.js";
import { readPreparedSessionCompactionInWorker } from "./session-compaction-prepared.js";

let state: OpenClawTestState;
let fixture: Awaited<ReturnType<typeof createSessionColdStorageFixture>>;
let seedPath: string;
let aliasStorePath: string;

beforeAll(async () => {
  state = await createOpenClawTestState({ scenario: "minimal" });
  fixture = await createSessionColdStorageFixture(state.statePath("selection.sqlite"));
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  seedPath = state.statePath("selection-seed.sqlite");
  await fs.copyFile(fixture.scope.storePath, seedPath);
  aliasStorePath = state.statePath("alias", "selection.sqlite");
  if (process.platform === "win32") {
    await fs.symlink(state.stateDir, state.statePath("alias"), "junction");
  } else {
    await fs.mkdir(state.statePath("alias"));
    await fs.symlink(fixture.scope.storePath, aliasStorePath, "file");
  }
});
beforeEach(async () => {
  await fs.copyFile(seedPath, fixture.scope.storePath);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});
afterAll(async () => {
  await state.cleanup();
});

it("archives by default after 30 days, respects opt-out, and restores history", async () => {
  const defaultFixture = await createSessionColdStorageFixture(state.statePath("default.sqlite"));
  const config = {
    agents: { entries: { main: {} } },
    session: { store: defaultFixture.scope.storePath },
  };
  const run = () => runSessionColdStorageMaintenance({ config });
  setTranscriptActivity(defaultFixture.options, historicalId, Date.now() - 15 * 86_400_000);
  const recent = defaultFixture.snapshot();
  await expect(run()).resolves.toMatchObject({ archivedTranscripts: 0 });
  expect(defaultFixture.snapshot()).toEqual(recent);
  setTranscriptActivity(defaultFixture.options, historicalId, Date.now() - 31 * 86_400_000);
  const old = defaultFixture.snapshot();
  await expect(
    maintain(maintenanceConfig(defaultFixture.scope.storePath, false)),
  ).resolves.toMatchObject({
    archivedTranscripts: 0,
  });
  expect(defaultFixture.snapshot()).toEqual(old);
  await expect(run()).resolves.toMatchObject({ archivedTranscripts: 1 });
  expect(readSessionColdTranscript(defaultFixture.database(), historicalId)).toBeDefined();
  await restoreSessionColdTranscript(defaultFixture.scope);
  expect(defaultFixture.snapshot()).toEqual(old);
});

it("skips empty archive dispatches and archives later writes after reopening the same store", async () => {
  const storePath = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
  const { db } = openOpenClawAgentDatabase({ agentId: "main", path: storePath });
  db.exec("VACUUM");
  expect(db.prepare("PRAGMA freelist_count").get()).toEqual({ freelist_count: 0 });
  for (const table of ["transcript_events", "session_transcript_cold_archives"]) {
    expect(db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()).toBeUndefined();
  }
  await closeOpenClawAgentDatabaseByPathAsync(storePath);

  const post = vi.spyOn(Worker.prototype, "postMessage");
  const isPrepare = (message: unknown) =>
    typeof message === "object" &&
    message !== null &&
    "operation" in message &&
    message.operation === "cold-prepare";
  const prepares = () => post.mock.calls.filter(([message]) => isPrepare(message)).length;
  const config = maintenanceConfig(storePath);
  const emptyDispatches: number[] = [];
  for (let sweep = 0; sweep < 5; sweep++) {
    const before = prepares();
    await expect(maintain(config)).resolves.toEqual({
      archivedTranscripts: 0,
      externalizedTranscripts: 0,
    });
    emptyDispatches.push(prepares() - before);
  }

  const written = await createSessionColdStorageFixture(storePath);
  await closeOpenClawAgentDatabaseByPathAsync(storePath);
  const before = prepares();
  await expect(maintain(config)).resolves.toEqual({
    archivedTranscripts: 1,
    externalizedTranscripts: 0,
  });
  expect(prepares() - before).toBe(1);
  await restoreSessionColdTranscript(written.scope);
  expect(written.snapshot()).toEqual(written.original);
  expect(emptyDispatches).toEqual([0, 0, 0, 0, 0]);
});

function delayPreparation() {
  const entered = createDeferred();
  const release = createDeferred();
  const run = archiveWorkers.prepareSqliteColdArchiveBatch;
  vi.spyOn(archiveWorkers, "prepareSqliteColdArchiveBatch").mockImplementation(async (...args) => {
    const result = await run(...args);
    entered.resolve();
    await release.promise;
    return result;
  });
  const worker = vi.spyOn(archiveWorkers, "runSqliteTranscriptArchiveWorkerOperation");
  return { entered, release, worker };
}

function expectHistoryUnchanged() {
  expect(fixture.snapshot()).toEqual(fixture.original);
  expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeUndefined();
}

function maintain(config = maintenanceConfig(fixture.scope.storePath), assertCurrent?: () => void) {
  return runSessionColdStorageMaintenance({ config, assertCurrent });
}

it.each([
  ["a newly admitted normalized logical key", "protected"],
  ["a newly registered live run", "registry"],
  ["an unrelated newly admitted key", "unrelated"],
  ["revoked configuration", "configuration"],
])("rechecks %s after worker selection without parent SQLite", async (_name, change) => {
  const protectsHistory = change !== "unrelated";
  const ownerStorePath =
    change === "configuration"
      ? fixture.scope.storePath
      : protectsHistory
        ? state.statePath("selection.json")
        : aliasStorePath;
  const delayed = delayPreparation();
  const observer = observeParentSqlite();
  const config = maintenanceConfig(ownerStorePath);
  const pending = maintain(
    config,
    change === "configuration"
      ? () => {
          if (!config.session.maintenance.coldStorage.enabled) {
            throw new Error("Cold maintenance configuration was revoked");
          }
        }
      : undefined,
  );
  const outcome = pending.catch((error: unknown) => error);
  let admission: Awaited<ReturnType<typeof beginSessionEffect>> | undefined;
  try {
    await awaitGateBeforeSettlement(
      delayed.entered.promise,
      pending,
      "Cold selection was not dispatched",
    );
    if (change === "configuration") {
      config.session.maintenance.coldStorage.enabled = false;
    } else if (change === "registry") {
      registerAgentRunContext("cold-live-run", {
        agentId: "main",
        sessionKey: fixture.scope.sessionKey,
        projectSessionActive: true,
      });
    } else {
      admission = await beginSessionEffect({
        scope: ownerStorePath,
        identities: [
          protectsHistory ? fixture.scope.sessionKey.toUpperCase() : "agent:main:unrelated-work",
        ],
        assertAllowed: () => {},
      });
    }
    delayed.release.resolve();
    if (protectsHistory) {
      await expect(pending).rejects.toThrow(
        change === "configuration"
          ? "Cold maintenance configuration was revoked"
          : "Transcript became active",
      );
      expect(
        delayed.worker.mock.calls.some(([params]) => params.expectedMessageType === "reclaimed"),
      ).toBe(false);
    } else {
      await expect(pending).resolves.toEqual({
        archivedTranscripts: 1,
        externalizedTranscripts: 0,
      });
    }
    expect(observer.counts).toEqual(emptySqliteCounts());
  } finally {
    delayed.release.resolve();
    await outcome;
    observer.restore();
    clearAgentRunContext("cold-live-run");
    admission?.release();
    await admission?.released;
  }
  if (protectsHistory) {
    expectHistoryUnchanged();
  } else {
    const archive = readSessionColdTranscript(fixture.database(), historicalId)!;
    expect(
      (await fs.stat(resolveSessionColdArchivePath(ownerStorePath, archive.archive_name))).size,
    ).toBe(archive.archive_bytes);
  }
});

it.each(["registry", "resume-marker"] as const)(
  "keeps %s custody hot during cold selection",
  async (custody) => {
    if (custody === "registry") {
      registerAgentRunContext("cold-live-run", {
        agentId: "main",
        sessionKey: fixture.scope.sessionKey,
        projectSessionActive: true,
      });
    } else {
      replaceSessionEntrySync(fixture.scope, {
        sessionId: currentId,
        updatedAt: 1,
        resumeAfterRestart: {},
      });
    }
    const before = fixture.snapshot();
    try {
      await expect(maintain()).resolves.toEqual({
        archivedTranscripts: 0,
        externalizedTranscripts: 0,
      });
      expect(fixture.snapshot()).toEqual(before);
      expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeUndefined();
    } finally {
      clearAgentRunContext("cold-live-run");
    }
  },
);

it("propagates selection failure without a mutation or synchronous fallback", async () => {
  const failure = new Error("Cold selection worker refused");
  const worker = vi
    .spyOn(archiveWorkers, "prepareSqliteColdArchiveBatch")
    .mockRejectedValueOnce(failure);
  const observer = observeParentSqlite();
  try {
    await expect(maintain()).rejects.toBe(failure);
    expect(observer.counts).toEqual(emptySqliteCounts());
    expect(worker).toHaveBeenCalledOnce();
  } finally {
    observer.restore();
  }
  expectHistoryUnchanged();
});

function selectSingleColdWindow() {
  const selected = selectSessionColdBatch({
    databaseOptions: fixture.options,
    admissionIdentities: [],
    liveSessionKeys: [],
    cooledSessionIds: [],
    beforeMs: 100,
    maxTranscripts: 1,
    maxBytes: 64 * 1024 * 1024,
  });
  return selected.found && selected.value.plans.map((plan) => plan.sessionId);
}

it("fills an archive slot past an older window protected by another session", () => {
  setTranscriptActivity(fixture.options, historicalId, 1);
  setTranscriptActivity(fixture.options, currentId, 2);
  const referenceScope = {
    ...fixture.scope,
    sessionKey: "agent:main:older-window-reference",
    sessionId: "reference-current",
  };
  replaceSessionEntrySync(referenceScope, {
    sessionId: referenceScope.sessionId,
    updatedAt: 1,
    previousSessionId: historicalId,
  });
  expect(selectSingleColdWindow()).toEqual([currentId]);
});

it("fills a batch past a recently touched window without returning the recent history", () => {
  setTranscriptActivity(fixture.options, currentId, 2);
  const database = fixture.database();
  database
    .prepare("UPDATE session_windows SET updated_at = 100 WHERE session_id = ?")
    .run(historicalId);
  const recentWindows = 64;
  const addRecent = database.prepare(
    "INSERT INTO session_windows (session_id,session_key,created_at,updated_at,transcript_updated_at) VALUES (?, ?, 1, 100, 1)",
  );
  for (let i = 0; i < recentWindows; i++) {
    addRecent.run(`recent-${i}`, fixture.scope.sessionKey);
  }
  const reads = trackSqliteStatementExecutions(database, ["windows"], (sql) =>
    /\bsession_windows\b/i.test(sql) ? "windows" : null,
  );
  try {
    expect(selectSingleColdWindow()).toEqual([currentId]);
    expect(reads.rowCounts.windows).toBeLessThan(recentWindows);
  } finally {
    reads.restore();
  }
});

it("scans protection only when a batch slot and an old window remain", async () => {
  await expect(maintain()).resolves.toEqual({
    archivedTranscripts: 1,
    externalizedTranscripts: 0,
  });
  const archive = readSessionColdTranscript(fixture.database(), historicalId)!;
  const bytes = await fs.readFile(
    resolveSessionColdArchivePath(fixture.scope.storePath, archive.archive_name),
  );
  fixture
    .database()
    .prepare(
      "UPDATE session_transcript_cold_archives SET storage = 'sqlite', archive_blob = ? WHERE session_id = ?",
    )
    .run(bytes, historicalId);
  fixture
    .database()
    .prepare(
      "UPDATE session_windows SET updated_at = 1, transcript_updated_at = 1 WHERE session_id = ?",
    )
    .run(currentId);
  const referenceScope = {
    ...fixture.scope,
    sessionKey: "agent:main:cold-reference",
    sessionId: "cold-reference-current",
  };
  replaceSessionEntrySync(referenceScope, {
    sessionId: referenceScope.sessionId,
    updatedAt: 1,
    previousSessionId: currentId,
  });
  const input = {
    databaseOptions: fixture.options,
    admissionIdentities: [],
    liveSessionKeys: [],
    cooledSessionIds: [],
    beforeMs: 100,
    maxTranscripts: 1,
    maxBytes: 64 * 1024 * 1024,
  };
  for (const { maxTranscripts, beforeMs, needsProtection } of [
    { maxTranscripts: 1, beforeMs: 100, needsProtection: false },
    { maxTranscripts: 2, beforeMs: 1, needsProtection: false },
    { maxTranscripts: 2, beforeMs: 100, needsProtection: true },
  ]) {
    const observer = observeHostDataSql();
    try {
      const selected = selectSessionColdBatch({ ...input, maxTranscripts, beforeMs });
      expect(selected.found).toBe(true);
      if (!selected.found) {
        throw new Error("Cold selection database was not found");
      }
      expect(selected.value.externalizations.map((item) => item.session_id)).toEqual([
        historicalId,
      ]);
      expect(selected.value.plans).toEqual([]);
      expect(
        observer.queries.some(
          (sql) =>
            sql.includes('from "session_nodes"') &&
            sql.includes('"last_activity_at"') &&
            sql.includes('"last_interaction_at"'),
        ),
      ).toBe(needsProtection);
    } finally {
      observer.restore();
    }
  }
  replaceSessionEntrySync(referenceScope, {
    sessionId: referenceScope.sessionId,
    updatedAt: 1,
  });
  const unprotected = selectSessionColdBatch({ ...input, maxTranscripts: 2 });
  expect(unprotected.found && unprotected.value.plans.map((plan) => plan.sessionId)).toEqual([
    currentId,
  ]);
});

it("retains an embedded archive when its window gains an admitted owner after preparation", async () => {
  const config = maintenanceConfig(fixture.scope.storePath);
  await expect(maintain(config)).resolves.toEqual({
    archivedTranscripts: 1,
    externalizedTranscripts: 0,
  });
  const archive = readSessionColdTranscript(fixture.database(), historicalId)!;
  const bytes = await fs.readFile(
    resolveSessionColdArchivePath(fixture.scope.storePath, archive.archive_name),
  );
  const reboundKey = "agent:main:rebound-cold-owner";
  const reboundScope = {
    ...fixture.scope,
    sessionKey: reboundKey,
    sessionId: "rebound-cold-current",
  };
  replaceSessionEntrySync(reboundScope, { sessionId: reboundScope.sessionId, updatedAt: 1 });
  fixture
    .database()
    .prepare(
      "UPDATE session_transcript_cold_archives SET storage = 'sqlite', archive_blob = ? WHERE session_id = ?",
    )
    .run(bytes, historicalId);
  await closeOpenClawAgentDatabasesAsync();

  const delayed = delayPreparation();
  const pending = maintain(config);
  const outcome = pending.catch((error: unknown) => error);
  let admission: Awaited<ReturnType<typeof beginSessionEffect>> | undefined;
  try {
    await awaitGateBeforeSettlement(
      delayed.entered.promise,
      pending,
      "Cold externalization was not prepared",
    );
    fixture
      .database()
      .prepare("UPDATE session_windows SET session_key = ? WHERE session_id = ?")
      .run(reboundKey, historicalId);
    const before = fixture.snapshot();
    admission = await beginSessionEffect({
      scope: fixture.scope.storePath,
      identities: [reboundKey],
      assertAllowed: () => {},
    });
    delayed.release.resolve();
    await expect(pending).rejects.toThrow("Transcript ownership changed");
    expect(fixture.snapshot()).toEqual(before);
    expect(
      fixture
        .database()
        .prepare(
          "SELECT storage, archive_blob FROM session_transcript_cold_archives WHERE session_id = ?",
        )
        .get(historicalId),
    ).toEqual({ storage: "sqlite", archive_blob: new Uint8Array(bytes) });
  } finally {
    delayed.release.resolve();
    await outcome;
    admission?.release();
    await admission?.released;
  }
});

it("restores the captured cold source for compaction preflight", async () => {
  await expect(maintain()).resolves.toMatchObject({ archivedTranscripts: 1 });
  expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeDefined();
  const prepared = await readPreparedSessionCompactionInWorker(fixture.scope, {
    kind: "preflight",
  });
  expect(prepared.status).toBe("preflight");
  expect(prepared.reads.extractedRows).toBe(3);
  expectHistoryUnchanged();
});
