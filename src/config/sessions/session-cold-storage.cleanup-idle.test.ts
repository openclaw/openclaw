import { createHash } from "node:crypto";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as snapshots from "../../infra/sqlite-transaction.js";
import * as admission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseByPathAsync,
} from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { replaceSessionEntrySync } from "./session-accessor.js";
import * as archiveWorkers from "./session-accessor.sqlite-archive.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import * as coldMutations from "./session-cold-storage-mutation.js";
import { prepareSessionColdBatchInWorker } from "./session-cold-storage-prepare.js";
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
import { waitForSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import * as historyReaders from "./session-transcript-worker-readers.js";
import { prepareColdTranscriptPayload } from "./transcript-payload.js";

const tempDirs = createTempDirTracker();
const databasePaths: string[] = [];
const sharedDatabasePath = resolveOpenClawStateSqlitePath();
const header = '{"type":"session","id":"synthetic","version":3}';
const leftover = '{"type":"message","message":{"role":"user","content":"leftover"}}';
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

afterEach(async () => {
  vi.restoreAllMocks();
  for (const databasePath of databasePaths.splice(0)) {
    await waitForSessionTranscriptIndexReconcile({ agentId: "main", path: databasePath });
  }
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseByPathAsync(sharedDatabasePath);
  closeOpenClawAgentDatabasesForTest();
  tempDirs.cleanup();
});

afterAll(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});

function maintainDeferringIdlePages(storePath: string) {
  return runSessionColdStorageMaintenance({
    config: maintenanceConfig(storePath),
    deferIdlePageReclamation: true,
  });
}

async function createFixture(prefix: string) {
  const root = tempDirs.make(`openclaw-cold-cleanup-idle-${prefix}-`);
  const storePath = path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite");
  databasePaths.push(storePath);
  const fixture = await createSessionColdStorageFixture(storePath);
  const maintain = () => maintainDeferringIdlePages(storePath);
  await expect(maintain()).resolves.toEqual({
    archivedTranscripts: 1,
    externalizedTranscripts: 0,
  });
  expect(readSessionColdTranscript(fixture.database(), historicalId)?.storage).toBe("file");
  return { ...fixture, maintain };
}

it("skips preparation for recent, archived and protected chats until history becomes eligible", async () => {
  const root = tempDirs.make("openclaw-cold-recent-");
  const storePath = path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite");
  databasePaths.push(storePath);
  const { options, scope } = await createSessionColdStorageFixture(storePath);
  const maintain = () => maintainDeferringIdlePages(storePath);
  const prepare = vi.spyOn(archiveWorkers, "prepareSqliteColdArchiveBatch");
  setTranscriptActivity(options, historicalId, Date.now());
  setTranscriptActivity(options, currentId, Date.now());
  await maintain();
  expect(prepare).not.toHaveBeenCalled();
  setTranscriptActivity(options, historicalId);
  await expect(maintain()).resolves.toMatchObject({
    archivedTranscripts: 1,
  });
  await maintain();
  prepare.mockClear();
  await maintain();
  expect(prepare).not.toHaveBeenCalled();
  setTranscriptActivity(options, currentId);
  const reference = { ...scope, sessionKey: "agent:main:reference", sessionId: "reference" };
  const entry = { sessionId: reference.sessionId, updatedAt: Date.now() };
  replaceSessionEntrySync(reference, { ...entry, previousSessionId: currentId });
  await maintain();
  expect(prepare).not.toHaveBeenCalled();
  replaceSessionEntrySync(reference, entry);
  await expect(maintain()).resolves.toMatchObject({
    archivedTranscripts: 1,
  });
});

it.each(["overloaded", "timeout"] as const)(
  "falls back to archive preparation on idle reader %s but still rejects a draining store",
  async (code) => {
    const root = tempDirs.make("openclaw-cold-busy-reader-");
    const storePath = path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite");
    databasePaths.push(storePath);
    await createSessionColdStorageFixture(storePath);
    const config = maintenanceConfig(storePath);
    const prepare = vi.spyOn(archiveWorkers, "prepareSqliteColdArchiveBatch");
    const createReaders = historyReaders.createSessionHistoryWorkerReaders;
    const unavailable = new WorkerTaskError("store draining", "unavailable");
    const probe = vi
      .fn<ReturnType<typeof createReaders>["isColdStoreIdle"]>()
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(new WorkerTaskError("reader busy", code));
    vi.spyOn(historyReaders, "createSessionHistoryWorkerReaders").mockImplementation((run) => ({
      ...createReaders(run),
      isColdStoreIdle: probe,
    }));

    await expect(runSessionColdStorageMaintenance({ config })).rejects.toBe(unavailable);
    expect(prepare).not.toHaveBeenCalled();
    await expect(runSessionColdStorageMaintenance({ config })).resolves.toMatchObject({
      archivedTranscripts: 1,
    });
    expect(prepare).toHaveBeenCalled();
  },
);

type Fixture = Awaited<ReturnType<typeof createFixture>>;

function archiveIds(prefix: string, count: number) {
  return Array.from({ length: count }, (_, index) => `${prefix}-${String(index).padStart(4, "0")}`);
}

function seedFileArchives(fixture: Fixture, ids: readonly string[], archivedAt = 1) {
  runOpenClawAgentWriteTransaction(({ db }) => {
    const window = db.prepare(
      "INSERT INTO session_windows(session_id,session_key,created_at,updated_at) VALUES(?,?,1,1)",
    );
    const cold = db.prepare(
      "INSERT INTO session_transcript_cold_archives(session_id,generation,archive_name,archive_sha256,event_count,raw_bytes,archive_bytes,last_seq,archived_at,storage) VALUES(?,'generation',?,?,1,1,1,0,?,'file')",
    );
    const event = db.prepare(
      "INSERT INTO transcript_events(session_id,seq,event_json,event_utf8_bytes,navigation_json,created_at) VALUES(?,0,?,?,NULL,1)",
    );
    for (const id of ids) {
      const hash = createHash("sha256").update(id).digest("hex");
      window.run(id, fixture.scope.sessionKey);
      cold.run(id, `${hash}.jsonl.zst`, hash, archivedAt);
      event.run(id, header, Buffer.byteLength(header));
    }
  }, fixture.options);
}

function addCleanupLeftover(fixture: Fixture, sessionId: string) {
  runOpenClawAgentWriteTransaction(({ db }) => {
    const navigation = prepareColdTranscriptPayload(db, leftover).navigation_json;
    expect(navigation).not.toBeNull();
    db.prepare(
      "INSERT INTO transcript_events(session_id,seq,event_json,event_utf8_bytes,navigation_json,created_at) VALUES(?,1,?,?,?,1)",
    ).run(sessionId, leftover, Buffer.byteLength(leftover), navigation);
  }, fixture.options);
}

function leftoverPayload(fixture: Fixture, sessionId: string) {
  return fixture
    .database()
    .prepare("SELECT event_json FROM transcript_events WHERE session_id = ? AND seq = 1")
    .get(sessionId)?.event_json;
}

function observeCleanupDiscovery() {
  const passes: { discoveries: number; archives: number }[] = [];
  const scans: number[] = [];
  const snapshot = snapshots.runSqliteReadSnapshotSync;
  vi.spyOn(snapshots, "runSqliteReadSnapshotSync").mockImplementation((database, run, options) => {
    if (options?.operationLabel !== "cold transcript selection") {
      return snapshot(database, run, options);
    }
    const work = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database),
      ["archives", "scans"],
      (sql) =>
        sql.includes('as "hasCleanup"')
          ? "archives"
          : sql.includes('from "transcript_events"') &&
              sql.includes('"seq" >') &&
              !sql.includes("count(")
            ? "scans"
            : null,
    );
    try {
      return snapshot(database, run, options);
    } finally {
      passes.push({ discoveries: work.counts.archives, archives: work.rowCounts.archives });
      scans.push(work.counts.scans);
      work.restore();
    }
  });
  const inThread: typeof archiveWorkers.prepareSqliteColdArchiveBatch = async (
    input,
    assertCurrent,
  ) => [await prepareSessionColdBatchInWorker(input, assertCurrent)];
  const runInThread = () =>
    vi.spyOn(archiveWorkers, "prepareSqliteColdArchiveBatch").mockImplementation(inThread);
  let prepare = runInThread();
  return {
    passes,
    scans,
    inThread,
    get prepare() {
      return prepare;
    },
    useWorker: () => prepare.mockRestore(),
    useThread: () => {
      prepare = runInThread();
    },
  };
}

async function runPasses(fixture: Fixture, count: number) {
  for (let pass = 0; pass < count; pass++) {
    await fixture.maintain();
  }
}

describe("cold cleanup discovery after a clean pass", () => {
  it("verifies clean archives once and skips their row scans on later full passes", async () => {
    const fixture = await createFixture("verified");
    seedFileArchives(fixture, archiveIds("discovery", 200));
    const observed = observeCleanupDiscovery();
    const mutations = vi.spyOn(coldMutations, "runColdMutation");
    const workers = vi.spyOn(archiveWorkers, "runSqliteTranscriptArchiveWorkerOperation");
    const verdicts = () =>
      mutations.mock.calls.flatMap(([plan]) =>
        plan.kind === "cold-maintain" ? [plan.cleanupMarks?.verdicts.length ?? 0] : [],
      );

    await runPasses(fixture, 3);
    expect(observed.passes.map(({ archives }) => archives)).toEqual([128, 73]);
    expect(observed.scans).toEqual([128, 73]);
    expect(verdicts()).toEqual([128, 73]);
    expect(workers).not.toHaveBeenCalled();
    expect(
      fixture
        .database()
        .prepare("SELECT count(*) AS count FROM session_transcript_cold_cleanup_marks")
        .get(),
    ).toEqual({ count: 201 });

    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow.call(Date) + SIX_HOURS_MS + 1);
    observed.passes.length = 0;
    observed.scans.length = 0;
    mutations.mockClear();
    await runPasses(fixture, 3);
    expect(observed.passes.map(({ archives }) => archives)).toEqual([128, 73]);
    expect(observed.scans).toEqual([0, 0]);
    expect(verdicts()).toEqual([]);

    addCleanupLeftover(fixture, "discovery-0150");
    vi.spyOn(Date, "now").mockImplementation(() => realNow.call(Date) + 2 * SIX_HOURS_MS + 2);
    observed.passes.length = 0;
    observed.scans.length = 0;
    await runPasses(fixture, 2);
    expect(observed.passes.map(({ archives }) => archives)).toEqual([128, 73]);
    expect(observed.scans).toEqual([0, 1]);
    expect(leftoverPayload(fixture, "discovery-0150")).toBeNull();
  });

  it("rolls back clean marks if maintenance is retired at commit and retries the same page", async () => {
    const fixture = await createFixture("retired");
    seedFileArchives(fixture, archiveIds("retired", 3));
    const verified = () =>
      fixture
        .database()
        .prepare("SELECT count(verified_rule) AS count FROM session_transcript_cold_cleanup_marks")
        .get();
    let retired = false;
    const probe = sqliteWorkerOwnerProbe.admission(admission, (request, grant, admit) => {
      if (request.stage === "commit") {
        retired = true;
      }
      admit(request, grant);
    });
    await expect(
      runSessionColdStorageMaintenance({
        config: maintenanceConfig(fixture.options.path),
        assertCurrent() {
          if (retired) {
            throw new Error("cleanup retired at commit");
          }
        },
      }),
    ).rejects.toThrow("cleanup retired at commit");
    probe.mockRestore();
    expect(verified()).toEqual({ count: 0 });
    await fixture.maintain();
    expect(verified()).toEqual({ count: 4 });
  });

  it("creates the mark table on first use in a store upgraded without it", async () => {
    const fixture = await createFixture("upgraded");
    seedFileArchives(fixture, archiveIds("upgraded", 3));
    fixture.database().exec("DROP TABLE session_transcript_cold_cleanup_marks");
    await closeOpenClawAgentDatabasesAsync();
    const observed = observeCleanupDiscovery();
    const marks = () =>
      fixture
        .database()
        .prepare(
          "SELECT count(*) AS count, count(verified_rule) AS verified FROM session_transcript_cold_cleanup_marks",
        )
        .get();

    await runPasses(fixture, 1);
    expect(observed.scans).toEqual([4]);
    expect(marks()).toEqual({ count: 0, verified: 0 });

    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow.call(Date) + SIX_HOURS_MS + 1);
    await runPasses(fixture, 1);
    expect(observed.scans).toEqual([4, 4]);
    expect(marks()).toEqual({ count: 4, verified: 4 });

    vi.spyOn(Date, "now").mockImplementation(() => realNow.call(Date) + 2 * SIX_HOURS_MS + 2);
    await runPasses(fixture, 1);
    expect(observed.scans).toEqual([4, 4, 0]);
    expect(readSessionColdTranscript(fixture.database(), historicalId)?.storage).toBe("file");
  });

  it("stops rereading clean file archives until the rescan interval or a restore attempt", async () => {
    const fixture = await createFixture("idle");
    seedFileArchives(fixture, archiveIds("discovery", 200));
    const observed = observeCleanupDiscovery();

    await runPasses(fixture, 5);
    expect(observed.passes).toEqual([
      { discoveries: 1, archives: 128 },
      { discoveries: 1, archives: 73 },
    ]);

    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow.call(Date) + SIX_HOURS_MS + 1);
    observed.passes.length = 0;
    await runPasses(fixture, 3);
    expect(observed.passes.map(({ archives }) => archives)).toEqual([128, 73]);

    const restoreFailure = new Error("synthetic interrupted restoration");
    const worker = vi
      .spyOn(archiveWorkers, "runSqliteTranscriptArchiveWorkerOperation")
      .mockRejectedValueOnce(restoreFailure);
    await expect(restoreSessionColdTranscript(fixture.scope)).rejects.toThrow(
      restoreFailure.message,
    );
    worker.mockRestore();
    expect(readSessionColdTranscript(fixture.database(), historicalId)?.storage).toBe("file");
    observed.passes.length = 0;
    await runPasses(fixture, 3);
    expect(observed.passes.map(({ archives }) => archives)).toEqual([128, 73]);
  });

  it("archives newly eligible history while idle and resumes discovery afterwards", async () => {
    const fixture = await createFixture("eligible");
    seedFileArchives(fixture, archiveIds("discovery", 20));
    const observed = observeCleanupDiscovery();
    await runPasses(fixture, 2);
    expect(observed.passes.map(({ archives }) => archives)).toEqual([21]);

    const second = {
      ...fixture.scope,
      sessionKey: "agent:main:second-inactive-session",
      sessionId: "second-inactive-current",
    };
    replaceSessionEntrySync(second, { sessionId: second.sessionId, updatedAt: 1 });
    await replaceTranscriptEvents(second, [{ type: "session", id: second.sessionId }]);
    await waitForSessionTranscriptIndexReconcile(fixture.options);
    replaceSessionEntrySync(second, { sessionId: second.sessionId, updatedAt: 1 });
    setTranscriptActivity(fixture.options, second.sessionId, 2);
    observed.useWorker();
    await expect(fixture.maintain()).resolves.toEqual({
      archivedTranscripts: 1,
      externalizedTranscripts: 0,
    });
    expect(readSessionColdTranscript(fixture.database(), second.sessionId)?.storage).toBe("file");

    observed.useThread();
    observed.passes.length = 0;
    await runPasses(fixture, 2);
    expect(observed.passes.map(({ archives }) => archives)).toEqual([22]);
  });

  it("idles only after an uninterrupted clean pass and notices archives added elsewhere", async () => {
    const fixture = await createFixture("dirty");
    const ids = archiveIds("discovery", 200);
    seedFileArchives(fixture, ids);
    addCleanupLeftover(fixture, ids[150]!);
    const observed = observeCleanupDiscovery();

    await runPasses(fixture, 5);
    expect(observed.passes.map(({ archives }) => archives)).toEqual([128, 73, 128, 73]);
    expect(leftoverPayload(fixture, ids[150]!)).toBeNull();

    seedFileArchives(fixture, ["late-archive"], 2);
    addCleanupLeftover(fixture, "late-archive");
    observed.passes.length = 0;
    await runPasses(fixture, 2);
    expect(observed.passes.map(({ archives }) => archives)).toEqual([128, 74]);
    expect(leftoverPayload(fixture, "late-archive")).toBeNull();

    const failure = new Error("synthetic interrupted cleanup pass");
    observed.prepare.mockImplementationOnce(observed.inThread).mockRejectedValueOnce(failure);
    observed.passes.length = 0;
    await fixture.maintain();
    await expect(fixture.maintain()).rejects.toThrow(failure.message);
    await runPasses(fixture, 4);
    expect(observed.passes.map(({ archives }) => archives)).toEqual([128, 74, 128, 74]);
  });
});
