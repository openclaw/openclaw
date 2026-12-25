import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Compilable } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest, withTestTimeout } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { waitForGate } from "../../agents/entered-gate.test-support.js";
import { acquireStateDatabaseSchemaLease } from "../../infra/gateway-state-owner.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { openNodeSqliteDatabase, requireNodeSqlite } from "../../infra/node-sqlite.js";
import * as walTick from "../../infra/sqlite-wal-tick.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as workerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { drainAgentDatabaseResources } from "../../state/openclaw-agent-db-resources.js";
import {
  closeOpenClawAgentDatabaseByPath,
  closeOpenClawAgentDatabaseByPathAsync,
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import * as writeAdmission from "../../state/openclaw-agent-write-admission.js";
import { createOpenClawDatabaseMaintenanceScope } from "../../state/openclaw-state-db-async-lifecycle.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import * as diskBudgetFiles from "./disk-budget-files.js";
import * as diskBudget from "./disk-budget.js";
import { createAdmissionWork } from "./session-accessor.sqlite-admission.test-support.js";
import { runExclusiveSqliteTranscriptArchiveWorker } from "./session-accessor.sqlite-archive.js";
import {
  loadSessionEntryReadOnly,
  replaceSessionEntry,
  replaceSessionEntrySync,
} from "./session-accessor.sqlite-entry.js";
import { deleteSessionEntryLifecycle } from "./session-accessor.sqlite-lifecycle.js";
import * as pageReclamation from "./session-accessor.sqlite-page-reclamation.js";
import {
  getSessionKysely,
  runExclusiveSqliteSessionWrite,
} from "./session-accessor.sqlite-scope.js";
import { appendTranscriptMessage } from "./session-accessor.sqlite-transcript-write.js";
import {
  pruneAllSessionTranscriptArchivesToHighWater,
  reclaimSqliteFreePages,
} from "./session-history-archive-pruning.js";
import type { SessionArchivePruningOperations } from "./session-history-archive-pruning.types.js";
import { withSessionHistoryBudgetSweepsForTest } from "./session-history-budget.test-support.js";
import { enforceSqliteSessionHistoryDiskBudget } from "./session-history-eviction.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";

let state: OpenClawTestState;
const { releases, own, releaseAndSettle } = createAdmissionWork();
const realOpen = openNodeSqliteDatabase;

beforeEach(async () => {
  state = await createOpenClawTestState({
    prefix: "archive-pruning-admission-",
    layout: "state-only",
  });
});

afterEach(async () => {
  await releaseAndSettle();
  vi.restoreAllMocks();
  await closeOpenClawAgentDatabasesAsync();
  await state.cleanup();
});

function freePages(database: ReturnType<typeof openOpenClawAgentDatabase>) {
  return Number(database.db.prepare("PRAGMA freelist_count").get()?.freelist_count);
}

function seedFreePages(
  database: ReturnType<typeof openOpenClawAgentDatabase>,
  scope: string,
  bytes: number,
) {
  database.db
    .prepare(
      "INSERT INTO cache_entries(scope, key, blob, updated_at) VALUES (?, 'padding', zeroblob(?), 1)",
    )
    .run(scope, bytes);
  database.db.prepare("DELETE FROM cache_entries WHERE scope = ?").run(scope);
  return database.walMaintenance.checkpoint();
}

function interceptArchives(
  wrap: (
    archives: SessionArchivePruningOperations,
    options: { path: string },
  ) => SessionArchivePruningOperations,
) {
  const withPages = pageReclamation.withSqliteSessionPageReclamation;
  vi.spyOn(pageReclamation, "withSqliteSessionPageReclamation").mockImplementation(
    <T>(...args: Parameters<typeof withPages<T>>) => {
      const [input, run] = args;
      return withPages(
        input,
        (reclaim, assertCurrent, options, archives, copyLog) =>
          run(reclaim, assertCurrent, options, wrap(archives, options), copyLog),
        args[2],
        args[3],
      );
    },
  );
}

function gate() {
  const entered = createDeferred();
  const release = createDeferred();
  releases.push(release.resolve);
  return { entered, release };
}

async function blockArchives() {
  const { entered, release } = gate();
  const blocker = own(
    runExclusiveSqliteTranscriptArchiveWorker(async () => {
      entered.resolve();
      await release.promise;
    }),
  );
  await entered.promise;
  return { release, blocker };
}

it("keeps native page cleanup outside archive admission", async () => {
  const options = {
    agentId: "main",
    env: state.env,
  };
  const database = openOpenClawAgentDatabase(options);
  const nativeReclaim = vi.spyOn(database.walMaintenance, "reclaimFreePages");
  const schemaLease = acquireStateDatabaseSchemaLease(database.path);
  const maintenance = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    assertOwnerCurrent: () => schemaLease.assertCurrent(),
    assertDatabaseAccess: schemaLease.assertDatabaseAccess,
  });
  const { release, blocker } = await blockArchives();
  const pageComplete = createDeferred();
  let archiveRead = false;
  const run = () =>
    pageReclamation.withSqliteSessionPageReclamation(
      options,
      async (reclaim, _assertCurrent, prepared, archives) => {
        const completed = await reclaimSqliteFreePages(prepared, undefined, {
          reclaimPages: reclaim,
          maxElapsedMs: 0,
          maxPages: 1,
        });
        expect(completed).toBe(false);
        expect(nativeReclaim).not.toHaveBeenCalled();
        expect(await reclaim(1)).toMatchObject({ checkpointCompleted: true });
        pageComplete.resolve();
        return archives.withWriter(async () => {
          archiveRead = true;
          return archives.read();
        });
      },
    );
  const work = own(maintenance.run(run));
  void work.catch(pageComplete.reject);
  try {
    await withTestTimeout(
      pageComplete.promise,
      10_000,
      "Native page cleanup waited for archive admission",
    );
    expect(nativeReclaim).toHaveBeenCalledOnce();
    expect(archiveRead).toBe(false);
    release.resolve();
    await expect(work).resolves.toBeNull();
    expect(archiveRead).toBe(true);
  } finally {
    release.resolve();
    await Promise.allSettled([blocker, work]);
    try {
      await maintenance.close();
    } finally {
      schemaLease.release();
    }
  }
});

it("retires a queued archive removal without waiting for unrelated archive work", async () => {
  const fixture = await publishedArchive();
  const queued = createDeferred();
  const { release, blocker } = await blockArchives();
  interceptArchives((archives) => ({
    ...archives,
    withWriter: (operation) => {
      const work = archives.withWriter(operation);
      queued.resolve();
      return work;
    },
  }));
  const work = fixture.prune();
  void work.catch(queued.reject);
  await withTestTimeout(queued.promise, 10_000, "Archive removal did not reach admission");
  const retirement = own(
    drainAgentDatabaseResources(
      { path: fixture.options.path, agentId: fixture.options.agentId },
      async () => undefined,
    ),
  );
  await withTestTimeout(retirement, 10_000, "Retirement waited on queued archive removal");
  release.resolve();
  const failure: unknown = await work.catch((error: unknown) => error);
  await blocker;
  fixture.expectUnchanged();
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toMatch(/revoked|closed/);
});

async function publishedArchive(content = "synthetic retained archive payload") {
  const sessionsDir = state.sessionsDir();
  fs.mkdirSync(sessionsDir, { recursive: true });
  const storePath = path.join(sessionsDir, "sessions.json");
  const sessionKey = "agent:main:archive-admission";
  const sessionId = "archived-generation";
  await replaceSessionEntry({ sessionKey, storePath }, { sessionId, updatedAt: 1 });
  await appendTranscriptMessage(
    { sessionKey, sessionId, storePath },
    { message: { role: "user", content } },
  );
  const deletion = await deleteSessionEntryLifecycle({
    storePath,
    target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
    archiveTranscript: true,
  });
  const archivePath = deletion.archivedTranscripts[0]?.archivedPath;
  assert(archivePath);
  const archivedBytes = fs.readFileSync(archivePath);
  const target = resolveSqliteTargetFromSessionStorePath(storePath);
  const options = { agentId: target.agentId ?? "main", path: target.path, env: state.env };
  const query = <T>(
    build: (db: ReturnType<typeof getSessionKysely>) => Compilable<T>,
    connection = openOpenClawAgentDatabase(options).db,
  ) => executeSqliteQuerySync(connection, build(getSessionKysely(connection))).rows;
  const readArchive = () =>
    query((db) =>
      db.selectFrom("session_transcript_archives").selectAll().where("session_id", "=", sessionId),
    )[0];
  const originalArchive = readArchive();
  assert(originalArchive);
  return {
    options,
    storePath,
    sessionId,
    archivePath,
    archivedBytes,
    originalArchive,
    readArchive,
    query,
    removeRow: () =>
      query((db) =>
        db.deleteFrom("session_transcript_archives").where("session_id", "=", sessionId),
      ),
    expectUnchanged() {
      expect(readArchive()).toEqual(originalArchive);
      expect(fs.readFileSync(archivePath)).toEqual(archivedBytes);
    },
    prune: (highWaterBytes = 1, databaseOptions = options) =>
      own(
        pruneAllSessionTranscriptArchivesToHighWater({
          archiveDirectory: sessionsDir,
          databaseOptions,
          highWaterBytes,
          storePath,
        }),
      ),
  };
}

it("skips writer admission when the archive budget target is already satisfied", async ({
  signal,
}) => {
  const fixture = await publishedArchive();
  const { entered, release } = gate();
  void own(
    runExclusiveSqliteSessionWrite(
      fixture.options,
      async () => {
        entered.resolve();
        await release.promise;
      },
      "session-entry.patch",
    ),
  );
  await entered.promise;
  const work = fixture.prune(Infinity);
  await expect(withinTest(work, signal)).resolves.toMatchObject({
    removedFiles: 0,
    checkpointIncomplete: 0,
  });
  fixture.expectUnchanged();
});

it("lets foreground writes settle while archive pruning scans physical usage", async ({
  signal,
}) => {
  const fixture = await publishedArchive();
  const { entered: scanning, release } = gate();
  const measure = diskBudget.measureSessionPhysicalDiskUsage;
  let measurements = 0;
  vi.spyOn(diskBudget, "measureSessionPhysicalDiskUsage").mockImplementation(async (storePath) => {
    if (++measurements === 3) {
      scanning.resolve();
      await release.promise;
    }
    return measure(storePath);
  });
  const work = fixture.prune();
  void work.catch(scanning.reject);
  await waitForGate(scanning.promise, work, "Archive pruning did not reach its usage scan", signal);
  const foreground = own(
    replaceSessionEntry(
      { sessionKey: "agent:main:foreground", storePath: fixture.storePath },
      { sessionId: "foreground", updatedAt: 2 },
    ),
  );
  await withinTest(foreground, signal);
  release.resolve();
  await expect(withinTest(work, signal)).resolves.toMatchObject({
    removedFiles: 1,
  });
});

it("enforces a physical archive budget without ordinary host SQLite calls", async () => {
  const fixture = await withSessionHistoryBudgetSweepsForTest(() =>
    publishedArchive(randomBytes(128 * 1024).toString("base64")),
  );
  const retained = { sessionKey: "agent:main:guard-retained", storePath: fixture.storePath };
  replaceSessionEntrySync(retained, { sessionId: "guard-retained", updatedAt: 1 });
  await closeOpenClawAgentDatabaseByPathAsync(fixture.options.path);
  const database = openOpenClawAgentDatabase(fixture.options);
  database.walMaintenance.checkpoint();
  database.db.exec("PRAGMA incremental_vacuum;");
  database.walMaintenance.checkpoint();
  const unpadded = await diskBudget.measureSessionPhysicalDiskUsage(fixture.storePath);
  const highWaterBytes = unpadded.totalBytes - Math.floor(fixture.archivedBytes.length / 2);
  const pageSize = Number(database.db.prepare("PRAGMA page_size").get()?.page_size);
  // sqlite-allow-raw -- Setup needs several real page units before archive selection and deletion.
  seedFreePages(database, "archive-worker-proof", pageSize * 1536);
  expect(freePages(database)).toBeGreaterThan(1024);
  const sqlite = requireNodeSqlite();
  const hostSql = observeHostDataSql();
  let result: Awaited<ReturnType<typeof enforceSqliteSessionHistoryDiskBudget>>;
  try {
    const calibration = new sqlite.DatabaseSync(":memory:");
    try {
      calibration.exec("CREATE TABLE calibration (value INTEGER)");
      calibration.prepare("INSERT INTO calibration VALUES (?)").run(1);
      const read = calibration.prepare("SELECT value FROM calibration");
      read.get();
      read.all();
      expect([...read.iterate()]).toHaveLength(1);
      expect(hostSql.calls).toHaveLength(6);
      expect(hostSql.calls.every((probe) => probe.mock.calls.length > 0)).toBe(true);
    } finally {
      calibration.close();
      hostSql.calls.forEach((probe) => probe.mockClear());
      hostSql.queries.length = 0;
    }
    result = await own(
      enforceSqliteSessionHistoryDiskBudget({
        storePath: fixture.storePath,
        mode: "enforce",
        maintenance: { maxDiskBytes: highWaterBytes, highWaterBytes },
      }),
    );
  } finally {
    hostSql.restore();
  }
  expect(result).toMatchObject({ removedEntries: 0, removedFiles: 1 });
  expect(result?.totalBytesAfter).toBeLessThanOrEqual(highWaterBytes);
  expect(fixture.readArchive()).toBeUndefined();
  expect(fs.existsSync(fixture.archivePath)).toBe(false);
  expect(loadSessionEntryReadOnly(retained)?.sessionId).toBe("guard-retained");
  expect(hostSql.queries).toEqual([]);
});

it("rejects another agent's archive without changing its canonical row or file", async () => {
  const fixture = await publishedArchive();
  const failure: unknown = await fixture
    .prune(0, { ...fixture.options, agentId: "other" })
    .catch((error: unknown) => error);
  fixture.expectUnchanged();
  const recovered = await fixture.prune(0);
  expect(recovered).toMatchObject({ removedFiles: 1 });
  expect(fixture.readArchive()).toBeUndefined();
  expect(fs.existsSync(fixture.archivePath)).toBe(false);
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toContain("main");
  expect(String(failure)).toContain("other");
});

it.each(["reader", "writer"] as const)(
  "native page reclamation defers without waiting for a pinned %s",
  (peerKind) => {
    const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    database.db.exec("PRAGMA wal_autocheckpoint = 0");
    expect(seedFreePages(database, "checkpoint-proof", 4 * 1024 * 1024)).toBe(true);
    const busyTimeout = database.db.prepare("PRAGMA busy_timeout").get();
    const peer = realOpen(database.path, { readOnly: peerKind === "reader" });
    let restoreCheckpoint: (() => void) | undefined;
    try {
      if (peerKind === "reader") {
        peer.exec("BEGIN");
        peer.prepare("SELECT COUNT(*) FROM cache_entries").get();
        database.db
          .prepare("INSERT INTO cache_entries(scope, key, blob, updated_at) VALUES (?, ?, ?, ?)")
          .run("checkpoint-proof", "new-frame", Buffer.from("retained"), 2);
      } else {
        const db = requireNativeSqliteDatabase(database.db);
        const prepare = db.prepare.bind(db);
        let checkpointObserved = false;
        const checkpoint = vi.spyOn(db, "prepare").mockImplementation((sql) => {
          const statement = prepare(sql);
          if (sql === "PRAGMA wal_checkpoint(TRUNCATE);" && !checkpointObserved) {
            const get = statement.get.bind(statement);
            statement.get = () => {
              const row = get();
              checkpointObserved = true;
              peer.exec("BEGIN IMMEDIATE");
              return row;
            };
          }
          return statement;
        });
        restoreCheckpoint = () => checkpoint.mockRestore();
      }
      const before = freePages(database);
      expect(before).toBeGreaterThan(512);
      const startedAt = performance.now();
      const blocked = database.walMaintenance.reclaimFreePages();
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      expect(peer.isTransaction).toBe(true);
      expect(freePages(database)).toBe(before);
      if (peerKind === "reader") {
        expect(blocked).toMatchObject({ checkpointCalls: 2, checkpointIncomplete: 2 });
      } else {
        expect(database.db.isTransaction).toBe(false);
      }
      expect(database.db.prepare("PRAGMA busy_timeout").get()).toEqual(busyTimeout);
      peer.exec("ROLLBACK");
      for (let remaining = freePages(database); remaining > 0; remaining = freePages(database)) {
        database.walMaintenance.reclaimFreePages();
        expect(freePages(database)).toBeLessThan(remaining);
      }
      expect(freePages(database)).toBe(0);
      if (peerKind === "reader") {
        expect(
          database.db
            .prepare("SELECT blob FROM cache_entries WHERE scope = ? AND key = ?")
            .get("checkpoint-proof", "new-frame")?.blob,
        ).toEqual(new Uint8Array(Buffer.from("retained")));
        expect(database.walMaintenance.checkpoint()).toBe(true);
        expect(fs.statSync(database.path + "-wal").size).toBe(0);
      }
      expect(database.db.prepare("PRAGMA busy_timeout").get()).toEqual(busyTimeout);
    } finally {
      restoreCheckpoint?.();
      if (peer.isTransaction) {
        peer.exec("ROLLBACK");
      }
      peer.close();
    }
  },
);

it("admits queued foreground writes before the next archive page reclaim pass", async () => {
  const options = { agentId: "main", env: state.env };
  const database = openOpenClawAgentDatabase(options);
  seedFreePages(database, "page-priority", 4 * 1024 * 1024);
  const before = freePages(database);
  const order: string[] = [];
  await own(
    pageReclamation.withSqliteSessionPageReclamation(
      options,
      async (reclaim, _current, prepared) => {
        expect(await reclaim(1)).toMatchObject({ vacuumPagesRequested: 1 });
        const { entered, release } = gate();
        const holder = own(
          runExclusiveSqliteSessionWrite(
            prepared,
            async () => {
              entered.resolve();
              await release.promise;
            },
            "session.transcript.batch",
          ),
        );
        await entered.promise;
        const requested = createDeferred();
        const write = writeAdmission.runOpenClawAgentWorkerWrite;
        vi.spyOn(writeAdmission, "runOpenClawAgentWorkerWrite").mockImplementation(
          <T>(...args: Parameters<typeof write<T>>) => {
            if (args[2]?.operationLabel === "session.history.free-pages") {
              const run = args[1];
              args[1] = () => {
                order.push("reclaim");
                return run();
              };
            }
            const result = write(...args);
            if (args[2]?.operationLabel === "session.history.free-pages") {
              requested.resolve();
            }
            return result;
          },
        );
        const next = own(reclaim(1));
        await requested.promise;
        const foreground = own(
          runExclusiveSqliteSessionWrite(
            prepared,
            async () => {
              order.push("foreground");
            },
            "session.transcript.batch",
          ),
        );
        release.resolve();
        await Promise.all([holder, foreground, next]);
        expect(order).toEqual(["foreground", "reclaim"]);
        expect(before - freePages(database)).toBe(2);
      },
    ),
  );
});

function databaseWithLargeLog() {
  const options = { agentId: "main", env: state.env };
  const database = openOpenClawAgentDatabase(options);
  expect(database.walMaintenance.checkpoint()).toBe(true);
  database.db.exec("PRAGMA wal_autocheckpoint = 0");
  const bytes = 8 * 1024 * 1024;
  const fileBytes = fs.statSync(database.path).size;
  database.db
    .prepare(
      "INSERT INTO cache_entries(scope, key, blob, updated_at) VALUES ('copy', 'padding', zeroblob(?), 1)",
    )
    .run(bytes);
  expect(fs.statSync(`${database.path}-wal`).size).toBeGreaterThan(bytes);
  return { options, copied: () => fs.statSync(database.path).size > fileBytes + bytes };
}

it("copies the log into the database without the writer before page cleanup starts its time limit", async () => {
  const { options, copied } = databaseWithLargeLog();
  const order: string[] = [];
  let save: (() => Promise<void>) | undefined;
  let copiedAt = Infinity;
  const runWalTick = walTick.runWalTick;
  vi.spyOn(walTick, "runWalTick").mockImplementationOnce(async (...args) => {
    await save?.();
    const result = await runWalTick(...args);
    copiedAt = performance.now();
    return result;
  });
  const maxElapsedMs = 60_000;
  const deadlines: Array<number | undefined> = [];
  await expect(
    own(
      pageReclamation.withSqliteSessionPageReclamation(
        options,
        (reclaim, assertCurrent, databaseOptions, _archives, copyLog) => {
          save = () =>
            runExclusiveSqliteSessionWrite(
              databaseOptions,
              async () => {
                order.push("save");
              },
              "session.transcript.batch",
            );
          return reclaimSqliteFreePages(databaseOptions, undefined, {
            reclaimPages: async (maxPages, deadline) => {
              if (deadlines.length === 0) {
                order.push(copied() ? "cleanup after copy" : "cleanup before copy");
              }
              deadlines.push(deadline);
              return reclaim(maxPages, deadline);
            },
            copyLog,
            assertCurrent,
            maxElapsedMs,
          });
        },
      ),
    ),
  ).resolves.toBe(true);
  expect(order).toEqual(["save", "cleanup after copy"]);
  expect(deadlines[0]! - maxElapsedMs).toBeGreaterThanOrEqual(copiedAt);
});

it("drops a queued log copy whose page cleanup owner stopped", async () => {
  const { options, copied } = databaseWithLargeLog();
  let stopped = false;
  const runWalTick = walTick.runWalTick;
  vi.spyOn(walTick, "runWalTick").mockImplementationOnce(async (...args) => {
    stopped = true;
    return runWalTick(...args);
  });
  const reclaimPages = vi.fn();
  await expect(
    own(
      pageReclamation.withSqliteSessionPageReclamation(
        options,
        (_reclaim, assertCurrent, databaseOptions, _archives, copyLog) =>
          reclaimSqliteFreePages(databaseOptions, undefined, {
            reclaimPages,
            copyLog,
            assertCurrent,
          }),
        () => {
          if (stopped) {
            throw new Error("page cleanup owner stopped");
          }
        },
      ),
    ),
  ).rejects.toThrow("page cleanup owner stopped");
  expect(copied()).toBe(false);
  expect(reclaimPages).not.toHaveBeenCalled();
});

it("bounds broker page reclamation and stops when its owner is revoked between units", async () => {
  const options = { agentId: "main", env: state.env };
  const database = openOpenClawAgentDatabase(options);
  seedFreePages(database, "page-revocation", 4 * 1024 * 1024);
  const before = freePages(database);
  expect(before).toBeGreaterThan(512);
  await own(reclaimSqliteFreePages(options, undefined, { maxPages: 31 }));
  expect(before - freePages(database)).toBe(31);
  let remaining: number | null = null;
  await own(
    pageReclamation.withSqliteSessionPageReclamation(options, async (reclaim) => {
      const first = await reclaim(1);
      expect(first).toMatchObject({ checkpointCompleted: true, vacuumPagesRequested: 1 });
      remaining = first.remainingFreePages;
      expect(remaining).toBeGreaterThan(0);
      expect(remaining).toBeLessThan(before);
      closeOpenClawAgentDatabaseByPath(database.path);
      await expect(reclaim(1)).rejects.toThrow(/revoked|closed/);
    }),
  );
  await closeOpenClawAgentDatabaseByPathAsync(database.path);
  const reopened = openOpenClawAgentDatabase(options);
  expect(freePages(reopened)).toBe(remaining);
});

it.each([
  { phase: "read-result", outcome: "revoked" },
  { phase: "before-read", outcome: "unpublished" },
  { phase: "after-unlink", outcome: "complete" },
  { phase: "after-unlink", outcome: "revoked" },
  { phase: "after-unlink", outcome: "unpublished" },
  { phase: "after-unlink", outcome: "republished" },
] as const)("preserves item writer authority at $phase ($outcome)", async ({ phase, outcome }) => {
  const fixture = await publishedArchive();
  const { entered, release } = gate();
  let held = false;
  let released = false;
  let laterWriterRan = false;
  const hold = async () => {
    if (held) {
      return;
    }
    held = true;
    entered.resolve();
    await release.promise;
  };
  interceptArchives((archives) => ({
    ...archives,
    read: async () => {
      if (!held && phase === "before-read") {
        await hold();
      }
      const result = await archives.read();
      if (!held && phase === "read-result") {
        await hold();
      }
      return result;
    },
  }));
  const rm = fs.promises.rm.bind(fs.promises);
  vi.spyOn(fs.promises, "rm").mockImplementation(async (...args) => {
    const result = await rm(...args);
    if (phase === "after-unlink" && args[0] === fixture.archivePath) {
      await hold();
    }
    return result;
  });
  const work = fixture.prune();
  await withTestTimeout(
    entered.promise,
    10_000,
    "Archive operation did not reach its held boundary",
  );
  const later = own(
    runExclusiveSqliteSessionWrite(
      fixture.options,
      async () => {
        expect(released).toBe(true);
        laterWriterRan = true;
      },
      "session.transcript.batch",
    ),
  );
  let changedPublicationAt: number | null = null;
  if (outcome === "republished") {
    assert(fixture.originalArchive.published_at !== null);
    changedPublicationAt = fixture.originalArchive.published_at + 1;
  }
  if (outcome === "revoked") {
    closeOpenClawAgentDatabaseByPath(fixture.options.path);
  } else if (outcome === "unpublished" || outcome === "republished") {
    using peer = realOpen(fixture.options.path);
    fixture.query(
      (db) =>
        db
          .updateTable("session_transcript_archives")
          .set({ published_at: changedPublicationAt })
          .where("session_id", "=", fixture.sessionId),
      peer,
    );
  }
  expect(laterWriterRan).toBe(false);
  released = true;
  release.resolve();
  let failure: unknown;
  const result = await work.catch((error: unknown) => {
    failure = error;
    return undefined;
  });
  await later;
  expect(laterWriterRan).toBe(true);
  if (outcome === "revoked") {
    await closeOpenClawAgentDatabaseByPathAsync(fixture.options.path);
  }
  const row = fixture.readArchive();
  if (outcome === "complete") {
    expect(row).toBeUndefined();
    expect(fs.existsSync(fixture.archivePath)).toBe(false);
    expect(failure).toBeUndefined();
    expect(result).toMatchObject({ removedFiles: 1 });
  } else {
    expect(row).toEqual({
      ...fixture.originalArchive,
      ...(outcome === "unpublished" || outcome === "republished"
        ? { published_at: changedPublicationAt }
        : {}),
    });
    if (phase === "after-unlink") {
      expect(fs.existsSync(fixture.archivePath)).toBe(false);
    } else {
      expect(fs.readFileSync(fixture.archivePath)).toEqual(fixture.archivedBytes);
    }
    if (outcome === "revoked") {
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).toMatch(/revoked|closed/);
    } else if (phase === "after-unlink") {
      expect(String(failure)).toContain(
        "SQLite session archive changed during pruning; retry cleanup.",
      );
    } else {
      expect(failure).toBeUndefined();
      expect(result).toMatchObject({ removedFiles: 0 });
    }
  }
});

it("preserves an unpublished canonical archive whose owner appears after legacy inventory", async () => {
  const fixture = await publishedArchive();
  const { archivePath, archivedBytes, originalArchive } = fixture;
  const sessionsDir = path.dirname(archivePath);
  const archiveName = path.basename(archivePath);
  fixture.removeRow();
  const canonicalArchive = {
    ...originalArchive,
    published_at: null,
  };
  let readingLegacyInventory = false;
  let inserted = false;
  const pruneLegacy = diskBudget.pruneSessionTranscriptArchivesToHighWater;
  vi.spyOn(diskBudget, "pruneSessionTranscriptArchivesToHighWater").mockImplementation(
    async (params) => {
      expect(
        fixture.query((db) =>
          db
            .selectFrom("session_transcript_archives")
            .select("archive_name")
            .where("archive_name", "=", archiveName),
        ),
      ).toEqual([]);
      readingLegacyInventory = true;
      try {
        return await pruneLegacy(params);
      } finally {
        readingLegacyInventory = false;
      }
    },
  );
  const readFiles = diskBudgetFiles.readSessionsDirFiles;
  vi.spyOn(diskBudgetFiles, "readSessionsDirFiles").mockImplementation(async (...args) => {
    const files = await readFiles(...args);
    if (readingLegacyInventory && !inserted && args[0] === sessionsDir) {
      expect(files.some((file) => file.path === archivePath)).toBe(true);
      using peer = realOpen(fixture.options.path);
      fixture.query(
        (db) => db.insertInto("session_transcript_archives").values(canonicalArchive),
        peer,
      );
      inserted = true;
    }
    return files;
  });
  const result = await fixture.prune();
  expect(inserted).toBe(true);
  expect(fixture.readArchive()).toEqual(canonicalArchive);
  expect(fs.existsSync(archivePath)).toBe(true);
  expect(fs.readFileSync(archivePath)).toEqual(archivedBytes);
  expect(result.removedFiles).toBe(0);
});

it("excludes peer publication until atomic legacy removal settles", async () => {
  const fixture = await publishedArchive();
  fixture.removeRow();
  const peer = realOpen(fixture.options.path);
  peer.exec("PRAGMA busy_timeout = 0;");
  let removing: string | undefined;
  let physicalPath: string | undefined;
  let attempted = false;
  let filePresentAtGrant = false;
  let peerEntered = false;
  let refusal: unknown;
  interceptArchives((archives, options) => {
    physicalPath = options.path;
    return {
      ...archives,
      removeLegacy: async (filePath) => {
        removing = filePath;
        try {
          return await archives.removeLegacy(filePath);
        } finally {
          removing = undefined;
        }
      },
    };
  });
  workerProbe.admission(workerAdmission, (request, grant, admit) => {
    if (
      !attempted &&
      removing === fixture.archivePath &&
      request.stage === "commit" &&
      isRecord(request.facts) &&
      isRecord(request.facts.identity) &&
      request.facts.identity.nativeLocation === physicalPath
    ) {
      attempted = true;
      filePresentAtGrant = fs.existsSync(fixture.archivePath);
      try {
        peer.exec("BEGIN IMMEDIATE");
        peerEntered = true;
      } catch (error) {
        refusal = error;
      } finally {
        if (peer.isTransaction) {
          peer.exec("ROLLBACK");
        }
      }
    }
    admit(request, grant);
  });
  let work: ReturnType<typeof pruneAllSessionTranscriptArchivesToHighWater> | undefined;
  try {
    work = fixture.prune();
    const result = await work;
    expect(fixture.readArchive()).toBeUndefined();
    expect(fs.existsSync(fixture.archivePath)).toBe(false);
    expect(result.removedFiles).toBe(1);
    expect(attempted).toBe(true);
    expect(filePresentAtGrant).toBe(true);
    expect(peerEntered).toBe(false);
    expect(refusal).toMatchObject({ errcode: 5 });
    assert(fixture.originalArchive.published_at !== null);
    fs.writeFileSync(fixture.archivePath, fixture.archivedBytes);
    peer.exec("BEGIN IMMEDIATE");
    fixture.query(
      (db) => db.insertInto("session_transcript_archives").values(fixture.originalArchive),
      peer,
    );
    peer.exec("COMMIT");
    fixture.expectUnchanged();
  } finally {
    if (peer.isTransaction) {
      peer.exec("ROLLBACK");
    }
    await Promise.allSettled([work]);
    peer.close();
  }
});
