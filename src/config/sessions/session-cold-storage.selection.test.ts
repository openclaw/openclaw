import fs from "node:fs/promises";
import { zstdCompressSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import {
  emptySqliteCounts,
  observeParentSqlite,
} from "../../../test/helpers/sqlite-parent-observer.js";
import {
  observeHostDataSql,
  observeSqliteReadSql,
  trackSqliteStatementExecutions,
} from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import * as snapshots from "../../infra/sqlite-transaction.js";
import { beginSessionEffect } from "../../sessions/session-controller.lifecycle.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import * as archiveWorkers from "./session-accessor.sqlite-archive.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { resolveSessionColdArchivePath } from "./session-cold-storage-codec.js";
import * as coldMutations from "./session-cold-storage-mutation.js";
import {
  SESSION_COLD_CLEANUP_RULE_VERSION,
  selectSessionColdBatch,
} from "./session-cold-storage-selection.js";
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
import { MAX_COMPRESSED_EVENT_BYTES } from "./transcript-payload-read.js";
import { prepareColdTranscriptPayload } from "./transcript-payload.js";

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

function selectColdWindowBatch(
  beforeMs = 100,
  databaseOptions = fixture.options,
  assertCurrent?: () => void,
) {
  return selectSessionColdBatch(
    {
      databaseOptions,
      admissionIdentities: [],
      liveSessionKeys: [],
      cooledSessionIds: [],
      beforeMs,
      maxTranscripts: 1,
      maxBytes: 64 * 1024 * 1024,
    },
    assertCurrent,
  );
}

function selectSingleColdWindow(assertCurrent?: () => void) {
  const selected = selectColdWindowBatch(100, fixture.options, assertCurrent);
  return selected.found && selected.value.plans.map((plan) => plan.sessionId);
}

function observesColdNodeProtection(sql: string) {
  return /^select .*"last_activity_at".*"last_interaction_at".*from "session_nodes"/i.test(sql);
}

function observeEmptyColdSelection(beforeMs: number, databaseOptions = fixture.options) {
  const protection = { statements: 0, rows: 0, textBytes: 0 };
  let windowReads = 0;
  const snapshot = snapshots.runSqliteReadSnapshotSync;
  const observer = vi
    .spyOn(snapshots, "runSqliteReadSnapshotSync")
    .mockImplementation((database, run, options) => {
      if (options?.operationLabel !== "cold transcript selection") {
        return snapshot(database, run, options);
      }
      const reads = trackSqliteStatementExecutions(
        requireNativeSqliteDatabase(database),
        ["windows", "protection"],
        (sql) =>
          observesColdNodeProtection(sql)
            ? "protection"
            : sql.includes('from "session_windows"')
              ? "windows"
              : null,
      );
      try {
        return snapshot(database, run, options);
      } finally {
        windowReads += reads.counts.windows;
        protection.statements += reads.counts.protection;
        protection.rows += reads.rowCounts.protection;
        protection.textBytes += reads.textBytes.protection;
        reads.restore();
      }
    });
  try {
    const selected = selectColdWindowBatch(beforeMs, databaseOptions);
    if (!selected.found) {
      throw new Error("Cold selection database was not found");
    }
    expect(selected.value.plans).toEqual([]);
    expect(windowReads).toBeGreaterThan(0);
    return { selection: selected.value, protection };
  } finally {
    observer.mockRestore();
  }
}

it("keeps the last row limit when cold cleanup resumes and starts a new window at full size", async () => {
  const store = await createSessionColdStorageFixture(state.statePath("resume-sweep.sqlite"));
  const config = maintenanceConfig(store.scope.storePath);
  const mutate = coldMutations.runColdMutation;
  let resuming = false;
  let resumedLimit: number | undefined;
  let freshLimit: number | undefined;
  vi.spyOn(coldMutations, "runColdMutation").mockImplementation(async (plan, ...rest) => {
    if (plan.kind === "cold-sweep") {
      if (plan.sessionId === historicalId && plan.afterSeq === undefined) {
        if (!resuming) {
          // Keep the index cleanup busy for the rest of this pass at five milliseconds per row.
          return {
            archivedTranscripts: 0,
            externalizedTranscripts: 0,
            restored: false,
            sweep: { rows: plan.maxRows, elapsedMs: plan.maxRows * 5 },
          };
        }
        resumedLimit ??= plan.maxRows;
      } else if (plan.sessionId === currentId) {
        freshLimit ??= plan.maxRows;
      }
    }
    return mutate(plan, ...rest);
  });
  await expect(maintain(config)).resolves.toMatchObject({ archivedTranscripts: 1 });
  resuming = true;
  setTranscriptActivity(store.options, currentId);
  await expect(maintain(config)).resolves.toMatchObject({ archivedTranscripts: 1 });
  expect({ resumedLimit, freshLimit }).toEqual({ resumedLimit: 4, freshLimit: 256 });
});

it("skips logical-session protection on the next sweep after all old windows are archived", async () => {
  // Restoration keeps a per-store cooldown across database reopenings.
  const store = await createSessionColdStorageFixture(state.statePath("second-cold-sweep.sqlite"));
  const config = maintenanceConfig(store.scope.storePath);
  setTranscriptActivity(store.options, currentId);
  await expect(maintain(config)).resolves.toEqual({
    archivedTranscripts: 2,
    externalizedTranscripts: 0,
  });
  const db = store.database();
  const archived = db
    .prepare(`
    SELECT window.session_id
    FROM session_windows AS window
    JOIN session_transcript_cold_archives AS cold ON cold.session_id = window.session_id
    JOIN transcript_events AS event ON event.session_id = window.session_id AND event.seq = 0
    WHERE window.updated_at < 100 AND window.transcript_updated_at < 100 AND cold.storage = 'file'
    ORDER BY window.session_id
  `)
    .all();
  expect(archived.map((row) => row.session_id)).toEqual([historicalId, currentId].toSorted());
  // Leave physical work for the next pass without adding a transcript candidate.
  db.exec(`
    INSERT INTO cache_entries(scope, key, value_json, blob, updated_at)
    VALUES ('cold-selection-test', 'free-pages', '{}', zeroblob(131072), 1);
    DELETE FROM cache_entries WHERE scope = 'cold-selection-test' AND key = 'free-pages';
  `);
  const freePages = Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count);
  expect(freePages).toBeGreaterThan(0);
  const { selection: second, protection } = observeEmptyColdSelection(100, store.options);
  expect(second.cleanupCursor).toEqual({ sessionId: historicalId });
  expect(second.cleanupSessionIds).toEqual([]);
  expect(second.freePages).toBe(freePages);
  const mutations = vi.spyOn(coldMutations, "runColdMutation");
  await expect(maintain(config)).resolves.toEqual({
    archivedTranscripts: 0,
    externalizedTranscripts: 0,
  });
  expect(mutations.mock.calls.map(([plan]) => plan.kind)).toEqual(["cold-maintain"]);
  await restoreSessionColdTranscript(store.scope);
  expect(store.snapshot().events.filter((row) => row.session_id === historicalId)).toEqual(
    store.original.events.filter((row) => row.session_id === historicalId),
  );
  const restored = store.database();
  expect(readSessionColdTranscript(restored, historicalId)).toBeUndefined();
  expect(readSessionColdTranscript(restored, currentId)).toBeDefined();
  expect(protection).toEqual({ statements: 0, rows: 0, textBytes: 0 });
});

it("skips logical-session protection when the only old window has no transcript events", async () => {
  await replaceTranscriptEvents({ ...fixture.scope, sessionId: currentId }, []);
  const beforeMs = Date.now() + 86_400_000;
  setTranscriptActivity(fixture.options, historicalId, beforeMs);
  const db = fixture.database();
  expect(readSessionColdTranscript(db, currentId)).toBeUndefined();
  const old = db
    .prepare(`
    SELECT window.session_id, count(event.seq) AS events
    FROM session_windows AS window
    LEFT JOIN transcript_events AS event ON event.session_id = window.session_id
    WHERE window.updated_at < ? AND window.transcript_updated_at < ?
    GROUP BY window.session_id
  `)
    .all(beforeMs, beforeMs);
  expect(old).toEqual([{ session_id: currentId, events: 0 }]);
  const { protection } = observeEmptyColdSelection(beforeMs);
  setTranscriptActivity(fixture.options, currentId, 1);
  setTranscriptActivity(fixture.options, historicalId, 2);
  expect(selectSingleColdWindow()).toEqual([historicalId]);
  expect(protection).toEqual({ statements: 0, rows: 0, textBytes: 0 });
});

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
  replaceSessionEntrySync(
    { ...fixture.scope, sessionKey: "agent:main:eventless" },
    { sessionId: "eventless", updatedAt: 1 },
  );
  const checkProtection = vi.fn();
  expect(selectSingleColdWindow(checkProtection)).toEqual([currentId]);
  expect(checkProtection).toHaveBeenCalledTimes(2);
});

it.each([128, 2048])(
  "carries incoming references past %i busy windows with tied timestamps",
  (count) => {
    const busyKey = "agent:main:busy";
    const reference = {
      ...fixture.scope,
      sessionKey: "agent:main:reference",
      sessionId: "reference",
    };
    replaceSessionEntrySync(reference, {
      sessionId: reference.sessionId,
      updatedAt: 1,
      previousSessionId: historicalId,
    });
    setTranscriptActivity(fixture.options, currentId, 1);
    const database = fixture.database();
    database
      .prepare(
        "INSERT INTO session_nodes (session_key,current_session_id,entry_json,updated_at) VALUES (?, 'busy', ?, 1)",
      )
      .run(busyKey, JSON.stringify({ sessionId: "busy", updatedAt: 1, resumeAfterRestart: {} }));
    const window = database.prepare(
      "INSERT INTO session_windows (session_id,session_key,created_at,updated_at,transcript_updated_at) VALUES (?, ?, 1, 1, 1)",
    );
    const event = database.prepare(
      "INSERT INTO transcript_events (session_id,seq,event_json,event_utf8_bytes,created_at) VALUES (?, 0, '{}', 2, 1)",
    );
    for (let index = 0; index < count; index++) {
      const id = `blocked-${index}`;
      window.run(id, busyKey);
      event.run(id);
    }
    const checkProtection = vi.fn();
    const observer = observeSqliteReadSql(requireNodeSqlite().StatementSync.prototype);
    try {
      expect(selectSingleColdWindow(checkProtection)).toEqual([currentId]);
      const ordered = observer.queries.filter(
        (sql) =>
          sql.includes('from "session_windows" as "window"') &&
          sql.includes('order by "window"."transcript_updated_at"'),
      );
      if (count === 128) {
        expect(checkProtection).toHaveBeenCalledTimes(3);
      } else {
        const fallbackSql = ordered.at(-1)!;
        const busyNotInPos = fallbackSql.indexOf('"window"."session_key" not in');
        const eventsPos = fallbackSql.indexOf('"transcript_events"');
        expect(busyNotInPos).toBeGreaterThan(0);
        expect(eventsPos).toBeGreaterThan(busyNotInPos);
      }
      expect(ordered.length).toBeGreaterThan(0);
      expect(ordered.length).toBeLessThanOrEqual(3);
    } finally {
      observer.restore();
    }
  },
);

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
      expect(observer.queries.some(observesColdNodeProtection)).toBe(needsProtection);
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

function selectColdCleanup(
  store: ColdStore,
  cleanupCursor?: { sessionId: string; afterSeq?: number },
) {
  const scans: number[] = [];
  const snapshot = snapshots.runSqliteReadSnapshotSync;
  const observer = vi
    .spyOn(snapshots, "runSqliteReadSnapshotSync")
    .mockImplementation((database, run, options) => {
      if (options?.operationLabel !== "cold transcript selection") {
        return snapshot(database, run, options);
      }
      const reads = trackSqliteStatementExecutions(
        requireNativeSqliteDatabase(database),
        ["scan"],
        (sql) =>
          sql.includes('from "transcript_events"') && sql.includes('"seq" >') ? "scan" : null,
      );
      try {
        return snapshot(database, run, options);
      } finally {
        scans.push(reads.counts.scan);
        reads.restore();
      }
    });
  try {
    const selected = selectSessionColdBatch({
      databaseOptions: store.options,
      admissionIdentities: [],
      liveSessionKeys: [],
      cooledSessionIds: [],
      beforeMs: 1,
      maxTranscripts: 1,
      maxBytes: 64 * 1024 * 1024,
      cleanupCursor,
    });
    if (!selected.found) {
      throw new Error("Cold selection database was not found");
    }
    return { ...selected.value, scans: scans.reduce((total, count) => total + count, 0) };
  } finally {
    observer.mockRestore();
  }
}

type ColdStore = Awaited<ReturnType<typeof createSessionColdStorageFixture>>;

async function archiveCleanHistory(name: string) {
  const store = await createSessionColdStorageFixture(state.statePath(`${name}.sqlite`));
  await expect(maintain(maintenanceConfig(store.scope.storePath))).resolves.toMatchObject({
    archivedTranscripts: 1,
  });
  const db = store.database();
  db.exec("DELETE FROM session_transcript_cold_cleanup_marks");
  const archive = readSessionColdTranscript(db, historicalId)!;
  expect(archive.storage).toBe("file");
  const maxSeq = Number(
    db
      .prepare("SELECT max(seq) AS seq FROM transcript_events WHERE session_id = ?")
      .get(historicalId)?.seq,
  );
  return { store, db, archive, maxSeq };
}

it("records a verdict only after a complete clean scan from the first row", async () => {
  const { store, db, archive, maxSeq } = await archiveCleanHistory("verdict-marks");
  const verdict = {
    sessionId: historicalId,
    archiveSha256: archive.archive_sha256,
    archivedAt: archive.archived_at,
    maxSeq,
    observedEpoch: null,
  };
  expect(selectColdCleanup(store)).toMatchObject({
    cleanupSessionIds: [],
    cleanupMarkVerdicts: [verdict],
    installCleanupMarks: false,
  });
  expect(selectColdCleanup(store, { sessionId: historicalId, afterSeq: 0 })).toMatchObject({
    cleanupSessionIds: [],
    cleanupMarkVerdicts: [],
  });
  const leftover = '{"type":"message","message":{"role":"user","content":"leftover"}}';
  db.prepare(
    "INSERT INTO transcript_events(session_id,seq,event_json,event_utf8_bytes,created_at) VALUES(?,?,?,?,1)",
  ).run(historicalId, maxSeq + 1, leftover, Buffer.byteLength(leftover));
  expect(selectColdCleanup(store)).toMatchObject({
    cleanupSessionIds: [historicalId],
    cleanupMarkVerdicts: [],
  });
  db.prepare("DELETE FROM transcript_events WHERE session_id = ? AND seq > ?").run(
    historicalId,
    maxSeq,
  );
  db.exec("DROP TABLE session_transcript_cold_cleanup_marks");
  await closeOpenClawAgentDatabasesAsync();
  expect(selectColdCleanup(store)).toMatchObject({
    cleanupSessionIds: [],
    cleanupMarkVerdicts: [],
    installCleanupMarks: true,
  });
});

async function archiveRows(name: string, count: number) {
  const { store, db, archive } = await archiveCleanHistory(name);
  const message = '{"type":"message","message":{"role":"user","content":"stripped"}}';
  const navigation = prepareColdTranscriptPayload(db, message).navigation_json!;
  const rows = Number(
    db
      .prepare("SELECT count(*) AS count FROM transcript_events WHERE session_id = ?")
      .get(historicalId)?.count,
  );
  const insert = db.prepare(
    "INSERT INTO transcript_events(session_id,seq,event_json,event_zstd,event_utf8_bytes,navigation_json,created_at) VALUES(?,?,NULL,NULL,?,?,1)",
  );
  const lastSeq = count + 1_000;
  db.exec("BEGIN");
  for (let seq = lastSeq - (count - rows) + 1; seq <= lastSeq; seq++) {
    insert.run(historicalId, seq, Buffer.byteLength(message), navigation);
  }
  db.exec("COMMIT");
  return { store, db, archive, lastSeq };
}

it("records a verdict for a clean archive that ends exactly at the row budget", async () => {
  const { store, archive, lastSeq } = await archiveRows("budget-marks", 65_536);
  expect(selectColdCleanup(store)).toMatchObject({
    cleanupSessionIds: [],
    cleanupCursor: { sessionId: historicalId, afterSeq: lastSeq },
    cleanupMarkVerdicts: [
      {
        sessionId: historicalId,
        archiveSha256: archive.archive_sha256,
        archivedAt: archive.archived_at,
        maxSeq: lastSeq,
        observedEpoch: null,
      },
    ],
  });
});

it("skips a clean archive only after maintenance verifies its last page", async () => {
  const { store } = await archiveRows("paged-marks", 65_537);
  const config = maintenanceConfig(store.scope.storePath);
  await maintain(config);
  const first = selectColdCleanup(store);
  expect(first.cleanupMarkVerdicts).toEqual([]);
  expect(first.scans).toBeGreaterThan(0);
  await maintain(config);
  expect(selectColdCleanup(store)).toMatchObject({
    cleanupSessionIds: [],
    cleanupMarkVerdicts: [],
    scans: 0,
  });
});

it("rechecks earlier rows after a payload write between cleanup pages", async () => {
  const { store, db, archive, lastSeq } = await archiveRows("changed-marks", 65_537);
  const first = selectColdCleanup(store);
  expect(first.cleanupCursor).toMatchObject({ sessionId: historicalId, afterSeq: lastSeq - 1 });
  expect(first.cleanupMarkVerdicts).toEqual([]);
  const message = '{"type":"message","message":{"role":"user","content":"leftover"}}';
  db.prepare(
    "INSERT INTO transcript_events(session_id,seq,event_json,event_utf8_bytes,created_at) VALUES(?,?,?,?,1)",
  ).run(historicalId, 500, message, Buffer.byteLength(message));
  db.prepare(
    "INSERT INTO session_transcript_cold_cleanup_marks(session_id,archive_sha256,archived_at,epoch) VALUES(?,?,?,1)",
  ).run(historicalId, archive.archive_sha256, archive.archived_at);
  expect(selectColdCleanup(store, first.cleanupCursor)).toMatchObject({
    cleanupSessionIds: [historicalId],
    cleanupMarkVerdicts: [],
  });
});

it("pins the cleanup rule that a verified mark stands for to its rule version", async () => {
  const { store, db, maxSeq } = await archiveCleanHistory("rule-pin-marks");
  const message = (role: string, content: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type: "message", id: `${role}-row`, message: { role, content, ...extra } });
  const plain = message("user", "leftover");
  const navigation = prepareColdTranscriptPayload(db, plain).navigation_json!;
  const corpus: Record<string, [string | null, Uint8Array | null, string | null]> = {
    "user text": [plain, null, null],
    "user text with an escape": [message("user", "caf\\u00e9"), null, null],
    "assistant text": [message("assistant", [{ type: "text", text: "answer" }]), null, null],
    "assistant tool call": [
      message("assistant", [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }]),
      null,
      null,
    ],
    "tool result": [
      message("toolResult", [{ type: "text", text: "file body" }], {
        toolCallId: "call-1",
        toolName: "read",
      }),
      null,
      null,
    ],
    "custom message": [
      JSON.stringify({
        type: "custom_message",
        id: "custom-row",
        customType: "status",
        content: "status",
        display: true,
      }),
      null,
      null,
    ],
    compaction: [
      JSON.stringify({ type: "compaction", id: "compaction-row", summary: "earlier turns" }),
      null,
      null,
    ],
    "model change": [
      JSON.stringify({ type: "model_change", id: "model-row", provider: "p", modelId: "m" }),
      null,
      null,
    ],
    "session header": [
      JSON.stringify({ type: "session", id: "header-row", version: 3 }),
      null,
      null,
    ],
    label: [
      JSON.stringify({ type: "label", id: "label-row", targetId: "user-row", label: "kept" }),
      null,
      null,
    ],
    "unknown event": [JSON.stringify({ type: "x-unknown", id: "unknown-row" }), null, null],
    "event without id": [
      JSON.stringify({ type: "message", message: { role: "user" } }),
      null,
      null,
    ],
    "invalid json": ["{not json", null, null],
    "user text with navigation": [plain, null, navigation],
    "compressed user text": [null, zstdCompressSync(Buffer.from(plain)), navigation],
    "stripped row": [null, null, navigation],
  };
  const insert = db.prepare(
    "INSERT INTO transcript_events(session_id,seq,event_json,event_zstd,event_utf8_bytes,navigation_json,created_at) VALUES(?,?,?,?,?,?,1)",
  );
  const cleanup: Record<string, boolean> = {};
  for (const [name, [eventJson, eventZstd, navigationJson]] of Object.entries(corpus)) {
    insert.run(
      historicalId,
      maxSeq + 1,
      eventJson,
      eventZstd,
      Buffer.byteLength(plain),
      navigationJson,
    );
    cleanup[name] = selectColdCleanup(store).cleanupSessionIds.includes(historicalId);
    db.prepare("DELETE FROM transcript_events WHERE session_id = ? AND seq > ?").run(
      historicalId,
      maxSeq,
    );
  }
  expect({
    rule: SESSION_COLD_CLEANUP_RULE_VERSION,
    maxCompressedEventBytes: MAX_COMPRESSED_EVENT_BYTES,
    cleanup,
  }).toEqual({
    rule: 1,
    maxCompressedEventBytes: 4 * 1024 * 1024,
    cleanup: {
      "user text": true,
      "user text with an escape": false,
      "assistant text": true,
      "assistant tool call": true,
      "tool result": true,
      "custom message": true,
      compaction: true,
      "model change": true,
      "session header": false,
      label: true,
      "unknown event": true,
      "event without id": true,
      "invalid json": false,
      "user text with navigation": true,
      "compressed user text": true,
      "stripped row": false,
    },
  });
});

it("does not install the mark table on a store without file archives", async () => {
  const store = await createSessionColdStorageFixture(state.statePath("quiet-marks.sqlite"));
  store.database().exec("DROP TABLE session_transcript_cold_cleanup_marks");
  await closeOpenClawAgentDatabasesAsync();
  expect(selectColdCleanup(store)).toMatchObject({
    cleanupSessionIds: [],
    cleanupMarkVerdicts: [],
    installCleanupMarks: false,
  });
});

it("skips the row scan of a verified archive only while every mark fact still matches", async () => {
  const { store, db, archive, maxSeq } = await archiveCleanHistory("verified-marks");
  const now = Date.now();
  const verified = {
    epoch: 3,
    archive_sha256: archive.archive_sha256,
    archived_at: archive.archived_at,
    verified_rule: SESSION_COLD_CLEANUP_RULE_VERSION,
    verified_at: now,
    verified_max_seq: maxSeq,
  };
  const setMark = (mark: typeof verified) => {
    db.prepare("DELETE FROM session_transcript_cold_cleanup_marks").run();
    db.prepare(
      "INSERT INTO session_transcript_cold_cleanup_marks(session_id,archive_sha256,archived_at,epoch,verified_rule,verified_at,verified_max_seq) VALUES(?,?,?,?,?,?,?)",
    ).run(
      historicalId,
      mark.archive_sha256,
      mark.archived_at,
      mark.epoch,
      mark.verified_rule,
      mark.verified_at,
      mark.verified_max_seq,
    );
  };
  setMark(verified);
  expect(selectColdCleanup(store)).toMatchObject({
    cleanupSessionIds: [],
    cleanupMarkVerdicts: [],
    cleanupCursor: { sessionId: historicalId },
    scans: 0,
  });
  for (const stale of [
    { verified_rule: SESSION_COLD_CLEANUP_RULE_VERSION + 1 },
    { archive_sha256: "f".repeat(64) },
    { archived_at: archive.archived_at + 1 },
    { verified_at: now - 7 * 24 * 60 * 60 * 1000 - 1 },
    { verified_max_seq: maxSeq - 1 },
  ]) {
    setMark({ ...verified, ...stale });
    const selected = selectColdCleanup(store);
    expect(selected.scans).toBeGreaterThan(0);
    expect(selected.cleanupMarkVerdicts).toEqual([
      {
        sessionId: historicalId,
        archiveSha256: archive.archive_sha256,
        archivedAt: archive.archived_at,
        maxSeq,
        observedEpoch: 3,
      },
    ]);
  }
  setMark(verified);
  expect(selectColdCleanup(store, { sessionId: historicalId, afterSeq: 0 }).scans).toBeGreaterThan(
    0,
  );
  db.prepare(
    "INSERT INTO session_transcript_fts_rows(id, session_id, message_id) VALUES(?,?,?)",
  ).run(987_654, historicalId, "orphan-cleanup-row");
  expect(selectColdCleanup(store)).toMatchObject({
    cleanupSessionIds: [historicalId],
    cleanupMarkVerdicts: [],
  });
});

it("verifies archives through maintenance and drops the mark when restoration completes", async () => {
  const store = await createSessionColdStorageFixture(state.statePath("restore-marks.sqlite"));
  const config = maintenanceConfig(store.scope.storePath);
  await expect(maintain(config)).resolves.toMatchObject({ archivedTranscripts: 1 });
  await expect(maintain(config)).resolves.toMatchObject({ archivedTranscripts: 0 });
  const archive = readSessionColdTranscript(store.database(), historicalId)!;
  const marks = () =>
    store
      .database()
      .prepare(
        "SELECT session_id, archive_sha256, archived_at, epoch, verified_rule FROM session_transcript_cold_cleanup_marks",
      )
      .all();
  expect(marks()).toEqual([
    {
      session_id: historicalId,
      archive_sha256: archive.archive_sha256,
      archived_at: archive.archived_at,
      epoch: 0,
      verified_rule: SESSION_COLD_CLEANUP_RULE_VERSION,
    },
  ]);
  await restoreSessionColdTranscript(store.scope);
  expect(readSessionColdTranscript(store.database(), historicalId)).toBeUndefined();
  expect(marks()).toEqual([]);
  expect(store.snapshot().events.filter((row) => row.session_id === historicalId)).toEqual(
    store.original.events.filter((row) => row.session_id === historicalId),
  );
});

it("filters tombstone, live, and recent-current windows in SQL before probing transcript_events or falling back to a full node scan", () => {
  setTranscriptActivity(fixture.options, currentId, 50);
  setTranscriptActivity(fixture.options, historicalId, 60);
  const database = fixture.database();
  const insertNode = database.prepare(
    "INSERT INTO session_nodes (session_key,current_session_id,entry_json,entry_valid,updated_at,last_activity_at,last_interaction_at) VALUES (?,?,?,?,?,?,?)",
  );
  const insertWindow = database.prepare(
    "INSERT INTO session_windows (session_id,session_key,created_at,updated_at,transcript_updated_at) VALUES (?,?,1,1,1)",
  );
  const insertEvent = database.prepare(
    "INSERT INTO transcript_events (session_id,seq,event_json,event_utf8_bytes,created_at) VALUES (?,0,'{}',2,1)",
  );
  // Seed >384 (128 + 256) older windows that must be excluded in SQL without triggering full node protection.
  const liveKey = "agent:main:live-old";
  insertNode.run(
    liveKey,
    "live-old-id",
    JSON.stringify({ sessionId: "live-old-id", updatedAt: 1 }),
    1,
    1,
    null,
    null,
  );
  insertWindow.run("live-old-id", liveKey);
  insertEvent.run("live-old-id");
  for (let i = 0; i < 200; i++) {
    const tombstoneKey = `agent:main:tombstone-${i}`;
    const tombstoneId = `tombstone-${i}`;
    insertNode.run(tombstoneKey, tombstoneId, "{}", -1, 1, null, null);
    insertWindow.run(tombstoneId, tombstoneKey);
    insertEvent.run(tombstoneId);

    const recentKey = `agent:main:recent-${i}`;
    const recentId = `recent-${i}`;
    const recentField = i % 3;
    insertNode.run(
      recentKey,
      recentId,
      JSON.stringify({ sessionId: recentId, updatedAt: recentField === 0 ? 100 : 1 }),
      1,
      recentField === 0 ? 100 : 1,
      recentField === 1 ? 100 : null,
      recentField === 2 ? 100 : null,
    );
    insertWindow.run(recentId, recentKey);
    insertEvent.run(recentId);
  }
  const observer = observeSqliteReadSql(requireNodeSqlite().StatementSync.prototype);
  try {
    const selected = selectSessionColdBatch({
      databaseOptions: fixture.options,
      admissionIdentities: [],
      liveSessionKeys: [liveKey],
      cooledSessionIds: [],
      beforeMs: 100,
      maxTranscripts: 1,
      maxBytes: 64 * 1024 * 1024,
    });
    expect(selected.found && selected.value.plans.map((plan) => plan.sessionId)).toEqual([
      currentId,
    ]);
    const windowQueries = observer.queries.filter(
      (sql) =>
        sql.includes('from "session_windows" as "window"') &&
        sql.includes('order by "window"."transcript_updated_at"'),
    );
    expect(windowQueries).toHaveLength(1);
    const windowSql = windowQueries[0]!;
    const coldArchivePos = windowSql.indexOf('"session_transcript_cold_archives"');
    const nodeExistsPos = windowSql.indexOf('"session_nodes"');
    const eventsExistsPos = windowSql.indexOf('"transcript_events"');
    expect(coldArchivePos).toBeGreaterThan(0);
    expect(nodeExistsPos).toBeGreaterThan(coldArchivePos);
    expect(eventsExistsPos).toBeGreaterThan(nodeExistsPos);

    // Must not fall back to a full session_nodes protection scan (only 1 narrowed protection query).
    const protectionQueries = observer.queries.filter(observesColdNodeProtection);
    expect(protectionQueries).toHaveLength(1);
    expect(protectionQueries[0]).toContain('"current_session_id" in');
  } finally {
    observer.restore();
  }
});
