import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getNodeSqliteKysely, iterateSqliteQuerySync } from "../../infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import {
  sqliteReaderDatabasePathKey,
  withSqliteReaderOwner,
} from "../../infra/sqlite-reader-lifecycle.js";
import {
  onSqliteWalCheckpoint,
  publishSqliteWalCheckpointObservation,
  type SqliteWalCheckpointSnapshot,
} from "../../infra/sqlite-wal-checkpoint.js";
import { createSqliteWalReclamationResult } from "../../infra/sqlite-wal-reclamation.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { ensureSessionTranscriptArchiveSchema } from "../../state/openclaw-agent-session-transcript-archive-schema.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import {
  drainSessionDiskBudgetWorkers,
  measureSessionPhysicalDiskUsage,
} from "./disk-budget-runtime.js";
import * as diskBudgetModule from "./disk-budget.js";
import type { SqliteSessionArchivePruningDiagnostics } from "./session-accessor.sqlite-contract.js";
import { replaceSessionEntry } from "./session-accessor.sqlite-entry.js";
import { readActiveTranscriptEntryAnchor } from "./session-accessor.sqlite-transcript-admitted-read.js";
import { appendTranscriptMessage } from "./session-accessor.sqlite-transcript-write.js";
import { rewriteTranscriptMessageAtAnchor } from "./session-accessor.transcript.js";
import * as archivePruningDiagnostics from "./session-history-archive-pruning-diagnostics.js";
import { reclaimSqliteFreePages } from "./session-history-archive-pruning.js";
import { withSessionHistoryBudgetSweepsForTest } from "./session-history-budget.test-support.js";
import {
  enforceSqliteSessionHistoryDiskBudget,
  inspectSqliteSessionHistoryDiskBudget,
  kickSessionHistoryDiskBudgetMaintenance,
} from "./session-history-eviction.js";
import { resolveMaintenanceConfigFromInput } from "./store-maintenance.js";

const warn = vi.hoisted(() => vi.fn());
const info = vi.hoisted(() => vi.fn());
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      return name === "sessions/history-eviction" ? { ...logger, warn, info } : logger;
    },
  };
});

let state: OpenClawTestState;
afterEach(async () => {
  vi.restoreAllMocks();
  await drainSessionDiskBudgetWorkers();
  await closeOpenClawAgentDatabasesAsync();
  await state?.cleanup();
});

const limit = (maxDiskBytes = 1, highWaterBytes = maxDiskBytes) =>
  resolveMaintenanceConfigFromInput({ mode: "enforce", maxDiskBytes, highWaterBytes });
const contains = (facts: Record<string, unknown>) =>
  expect.arrayContaining([expect.objectContaining(facts)]);
const noWork = { removedEntries: 0, removedFiles: 0 };
const deferred = { deferredReason: "checkpoint-incomplete", removedFiles: 0 };
type AgentDatabase = ReturnType<typeof openOpenClawAgentDatabase>;
type BudgetOptions = Pick<
  Parameters<typeof enforceSqliteSessionHistoryDiskBudget>[0],
  "agentId" | "env"
>;

function budget(storePath: string, maintenanceConfig = limit(), options: BudgetOptions = {}) {
  const params = {
    ...options,
    storePath,
    mode: "enforce" as const,
    maintenance: maintenanceConfig,
  };
  return {
    enforce: () => enforceSqliteSessionHistoryDiskBudget(params),
    inspect: () => inspectSqliteSessionHistoryDiskBudget(params),
    measure: () => measureSessionPhysicalDiskUsage(storePath),
    kick: (now?: number, force = false) =>
      withSessionHistoryBudgetSweepsForTest(async () => {
        kickSessionHistoryDiskBudgetMaintenance({
          ...options,
          storePath,
          maintenanceConfig,
          now,
          force,
        });
      }),
  };
}

async function emptyState() {
  state = await createOpenClawTestState({ layout: "state-only", scenario: "empty" });
  return path.join(state.sessionsDir(), "sessions.json");
}

function traffic(database: AgentDatabase) {
  return database.db.prepare(
    "INSERT OR REPLACE INTO cache_entries(scope,key,blob,updated_at) VALUES ('wal-proof','traffic',?,?)",
  );
}

function readTraffic(reader: ReturnType<typeof openNodeSqliteDatabase>) {
  const blob = reader.prepare("SELECT blob FROM cache_entries WHERE scope='wal-proof'").get()?.blob;
  assert(blob instanceof Uint8Array);
  return blob;
}

function insertArchive(database: AgentDatabase, index: number, name: string, bytes = Buffer.of(0)) {
  database.db
    .prepare(
      "INSERT INTO session_transcript_archives (session_id,generation,session_key,reason,encoding,archive_blob,archive_sha256,archive_name,created_at,published_at) VALUES (?, 'generation', ?, 'deleted', 'identity', ?, ?, ?, 1, 1)",
    )
    .run(`archive-${index}`, `agent:main:archive-${index}`, bytes, "0".repeat(64), name);
}

async function fixture(scenario: "minimal" | "empty" = "minimal", prefix = "wal-budget-") {
  state = await createOpenClawTestState({ prefix, layout: "state-only", scenario });
  const options = { agentId: "main", env: state.env };
  const database = openOpenClawAgentDatabase(options);
  ensureSessionTranscriptArchiveSchema(database.db);
  database.db.exec("PRAGMA wal_autocheckpoint=0");
  const sessions = state.sessionsDir();
  fs.mkdirSync(sessions, { recursive: true });
  return { options, database, sessions, storePath: path.join(sessions, "sessions.json") };
}

function observePruning(after?: (facts: SqliteSessionArchivePruningDiagnostics) => void) {
  const diagnostics: SqliteSessionArchivePruningDiagnostics[] = [];
  const observe = archivePruningDiagnostics.observeSessionArchivePruning;
  vi.spyOn(archivePruningDiagnostics, "observeSessionArchivePruning").mockImplementation(
    async <T>(...args: Parameters<typeof observe<T>>) => {
      try {
        const result = await observe(...args);
        after?.(args[0]);
        return result;
      } finally {
        diagnostics.push(structuredClone(args[0]));
      }
    },
  );
  return diagnostics;
}

it.each(["checkpointed", "newer-frames", "deleted-rows", "recovery-during-handoff"] as const)(
  "prunes archives after checkpoint recovery: %s",
  async (kind) => {
    const newerFrames = kind !== "checkpointed";
    const canonical = kind === "deleted-rows";
    const { options, database, storePath } = await fixture("minimal", "wal-budget-checkpointed-");
    const reader = openNodeSqliteDatabase(database.path, { readOnly: true });
    const write = traffic(database);
    let pendingRecovery: (() => void) | undefined;
    observePruning((facts) => {
      if (facts.checkpointIncomplete && pendingRecovery) {
        const recover = pendingRecovery;
        pendingRecovery = undefined;
        recover();
      }
    });
    write.run(Buffer.from("committed-init"), -1);
    expect(database.walMaintenance.checkpoint()).toBe(true);
    warn.mockClear();
    info.mockClear();
    try {
      for (let tick = 0; tick < 3; tick++) {
        if (reader.isTransaction) {
          reader.exec("ROLLBACK");
        }
        write.run(Buffer.from(`committed-${tick}`), tick);
        reader.exec("BEGIN");
        readTraffic(reader);
        const file = path.join(
          state.sessionsDir(),
          `traffic-${tick}.jsonl.deleted.2020-01-01T00-00-00.000Z`,
        );
        fs.writeFileSync(file, Buffer.alloc(256 * 1024, tick));
        if (canonical) {
          insertArchive(database, tick, path.basename(file));
        }
        const before = await measureSessionPhysicalDiskUsage(storePath);
        const { enforce } = budget(storePath, limit(before.totalBytes - 128 * 1024), options);
        if (newerFrames) {
          write.run(Buffer.from(`pending-${tick}`), tick);
          const recover = () => {
            reader.exec("ROLLBACK");
            expect(database.walMaintenance.checkpoint()).toBe(true);
            reader.exec("BEGIN");
            readTraffic(reader);
            write.run(Buffer.from(`newer-${tick}`), tick);
          };
          if (kind === "recovery-during-handoff") {
            pendingRecovery = recover;
          }
          await expect(enforce()).resolves.toMatchObject({ ...deferred, freedBytes: 0 });
          expect(fs.existsSync(file)).toBe(true);
          if (kind === "recovery-during-handoff") {
            expect(pendingRecovery).toBeUndefined();
          } else {
            recover();
          }
        }
        const result = await enforce();
        expect(result?.deferredReason).toBe(canonical ? "checkpoint-incomplete" : undefined);
        expect(result?.removedFiles).toBe(1);
        if (canonical) {
          const retry = await enforce();
          expect(retry).toMatchObject({ removedFiles: 0, overBudget: false });
          expect(retry?.deferredReason).toBeUndefined();
        } else {
          expect(result?.freedBytes).toBeGreaterThanOrEqual(256 * 1024);
        }
        expect(fs.existsSync(file)).toBe(false);
        expect(readTraffic(reader)).toEqual(
          new Uint8Array(Buffer.from(`${newerFrames ? "pending" : "committed"}-${tick}`)),
        );
      }
      if (!canonical) {
        expect(warn).toHaveBeenCalledTimes(newerFrames ? 3 : 0);
        expect(info).toHaveBeenCalledTimes(3);
        expect(info).toHaveBeenLastCalledWith(
          "session history disk budget cleanup completed",
          expect.objectContaining({ removedFiles: 1, removedEntries: 0 }),
        );
      }
    } finally {
      reader.close();
    }
  },
);

it.each(["transaction", "iterator"] as const)(
  "defers WAL-only pressure without deleting archives, names the %s, and resumes after checkpoint recovery",
  async (kind) => {
    const { options, database, sessions, storePath } = await fixture();
    const databasePathKey = sqliteReaderDatabasePathKey(database.path);
    const files = Array.from({ length: 4 }, (_, index) => {
      const name = `wal-${index}.jsonl.deleted.2020-01-01T00-00-00.000Z`;
      const bytes = Buffer.alloc(256 * 1024, 65 + index);
      insertArchive(database, index, name, bytes);
      fs.writeFileSync(path.join(sessions, name), bytes);
      return name;
    });
    const initialCheckpoints: SqliteWalCheckpointSnapshot[] = [];
    const stopObserving = onSqliteWalCheckpoint(({ databasePath, health, observedAtNs }) => {
      if (databasePath === databasePathKey) {
        initialCheckpoints.push({ health, observedAtNs });
      }
    });
    try {
      expect(database.walMaintenance.checkpoint()).toBe(true);
    } finally {
      stopObserving();
    }
    const previouslyCompleted = initialCheckpoints.at(-1);
    assert(previouslyCompleted);
    const initial = await measureSessionPhysicalDiskUsage(storePath);
    const maintenance = limit(initial.totalBytes + 1024, initial.totalBytes);
    const { enforce, inspect, measure, kick } = budget(storePath, maintenance, options);
    const operation = `fixture.session-catalog.${kind}`;
    const reader = withSqliteReaderOwner({ operation, ownerKind: "main" }, () =>
      openNodeSqliteDatabase(database.path, { readOnly: true }),
    );
    let releaseIterator: (() => void) | undefined;
    withSqliteReaderOwner({ operation, ownerKind: "main" }, () => {
      if (kind === "transaction") {
        reader.exec("BEGIN");
        reader.prepare("SELECT count(*) FROM session_transcript_archives").get();
      } else {
        const iterator = iterateSqliteQuerySync(
          reader,
          getNodeSqliteKysely<{ session_transcript_archives: { session_id: string } }>(reader)
            .selectFrom("session_transcript_archives")
            .select("session_id"),
        );
        iterator.next();
        releaseIterator = () => {
          iterator.return?.();
        };
      }
    });
    const readerFacts =
      kind === "iterator"
        ? { activeReaders: contains({ operation, kind }) }
        : {
            readerDiagnostics: contains({
              nativeStatements: "unobserved",
              connections: contains({ operation, transactionOpen: true }),
            }),
          };
    const release = () => {
      releaseIterator?.();
      if (reader.isTransaction) {
        reader.exec("ROLLBACK");
      }
    };
    const diagnostics = observePruning();
    warn.mockClear();
    try {
      const write = traffic(database);
      for (let index = 0; index < 4; index++) {
        write.run(Buffer.alloc(512 * 1024, index), index);
      }
      const before = await measure();
      expect(before.totalBytes - before.databaseWalBytes).toBeLessThan(maintenance.maxDiskBytes!);
      const blocked = await enforce();
      expect(blocked).toMatchObject({
        ...noWork,
        deferredReason: "checkpoint-incomplete",
        totalBytesBefore: before.totalBytes,
        totalBytesAfter: before.totalBytes,
        walBytesBefore: before.databaseWalBytes,
        walBytesAfter: before.databaseWalBytes,
        checkpoint: { state: "blocked", ...readerFacts },
      });
      expect(diagnostics).toEqual([
        expect.objectContaining({
          completed: false,
          checkpointCalls: 10,
          checkpointIncomplete: 1,
          walBytesBefore: before.databaseWalBytes,
          walBytesAfter: before.databaseWalBytes,
        }),
      ]);
      assert(blocked?.checkpoint);
      publishSqliteWalCheckpointObservation(database.path, {
        ...previouslyCompleted,
        health: {
          ...previouslyCompleted.health,
          observedAtMs: blocked.checkpoint.observedAtMs + 3600_000,
          lastCompletedAtMs: blocked.checkpoint.observedAtMs + 3600_000,
        },
      });
      for (let hour = 1; hour <= 3; hour++) {
        await expect(enforce()).resolves.toMatchObject(deferred);
      }
      expect((await measure()).databaseWalBytes).toBe(before.databaseWalBytes);
      expect(files.every((name) => fs.existsSync(path.join(sessions, name)))).toBe(true);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        "session history disk budget deferred until a completed WAL checkpoint is observed",
        expect.objectContaining({
          reason: "checkpoint-incomplete",
          checkpoint: expect.objectContaining(readerFacts),
        }),
      );
      expect(await inspect()).toMatchObject({
        wouldMutate: false,
        diskBudget: { deferredReason: deferred.deferredReason },
      });
      release();
      if (kind === "iterator") {
        database.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        expect(fs.statSync(`${database.path}-wal`).size).toBe(0);
        await kick(Date.now() + 4 * 3600_000, true);
        expect((await measure()).totalBytes).toBeLessThanOrEqual(maintenance.highWaterBytes!);
      }
      const recovered = await enforce();
      expect(recovered?.deferredReason).toBeUndefined();
      expect(recovered?.totalBytesAfter).toBeLessThanOrEqual(maintenance.highWaterBytes!);
      expect(diagnostics.at(-1)).toMatchObject({ completed: true, checkpointIncomplete: 0 });
      expect(() =>
        JSON.stringify({ blocked, recovered, diagnostics, health: database.walMaintenance.health }),
      ).not.toThrow();
    } finally {
      release();
      reader.close();
    }
  },
);

it("retries retained WAL after a complete passive checkpoint and reader release on the budget cadence", async () => {
  const { options, database, storePath } = await fixture("empty");
  expect(database.walMaintenance.checkpoint()).toBe(true);
  const payload = Buffer.alloc(512 * 1024, 65);
  traffic(database).run(payload, 1);
  const reader = openNodeSqliteDatabase(database.path, { readOnly: true });
  reader.exec("BEGIN");
  assert(payload.equals(readTraffic(reader)), "reader payload bytes");
  const diagnostics = observePruning();
  const { enforce, inspect, measure, kick } = budget(storePath, limit(), options);
  try {
    await enforce();
    await expect(enforce()).resolves.toMatchObject({ ...noWork, freedBytes: 0 });
    expect(diagnostics.at(-1)).toMatchObject({
      checkpointCalls: 2,
      checkpointIncomplete: 0,
      checkpoint: { state: "complete" },
    });
    expect(database.db.prepare("PRAGMA freelist_count").get()?.freelist_count).toBe(0);
    const before = await measure();
    expect(before.databaseWalBytes).toBeGreaterThan(0);
    reader.exec("ROLLBACK");
    expect((await measure()).databaseWalBytes).toBe(before.databaseWalBytes);
    await expect(inspect()).resolves.toMatchObject({ wouldMutate: false });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await kick();
    expect((await measure()).databaseWalBytes).toBe(before.databaseWalBytes);
    clock.mockReturnValue(now + 31 * 60_000);
    await kick();
    const after = await measure();
    expect(after.databaseWalBytes).toBe(0);
    expect(after.totalBytes).toBeLessThan(before.totalBytes);
    assert(payload.equals(readTraffic(requireNativeSqliteDatabase(database.db))), "WAL payload");
  } finally {
    reader.close();
  }
});

it("coalesces forced kicks during and after a sweep until the one-minute interval expires", async () => {
  const storePath = await emptyState();
  const tempDir = state.sessionsDir();
  const agentPath = path.join(path.dirname(tempDir), "agent", "openclaw-agent.sqlite");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const measurement = vi
    .spyOn(diskBudgetModule, "measureSessionPhysicalDiskUsage")
    .mockResolvedValue({
      databaseWalBytes: 0,
      totalBytes: 0,
    });
  const maintenanceConfig = limit();
  const kick = (locator = storePath) =>
    kickSessionHistoryDiskBudgetMaintenance({
      storePath: locator,
      force: true,
      maintenanceConfig,
    });
  const settle = async () => {
    await enforceSqliteSessionHistoryDiskBudget({
      storePath,
      mode: "warn",
      maintenance: { maxDiskBytes: null, highWaterBytes: null },
    });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  };
  kick();
  for (let index = 0; index < 10; index++) {
    kick(agentPath);
  }
  await settle();
  expect(measurement).toHaveBeenCalledOnce();

  clock.mockReturnValue(now + 59_999);
  kick(agentPath);
  await settle();
  expect(measurement).toHaveBeenCalledOnce();

  clock.mockReturnValue(now + 60_000);
  kick();
  await settle();
  expect(measurement).toHaveBeenCalledTimes(2);
});

it("reclaims newly freed pages after rewriting a protected current transcript", async () => {
  const storePath = await emptyState();
  const scope = { storePath, sessionKey: "agent:main:locked-budget", sessionId: "locked-budget" };
  await withSessionHistoryBudgetSweepsForTest(async () => {
    await replaceSessionEntry(scope, {
      sessionId: scope.sessionId,
      updatedAt: 1,
      modelSelectionLocked: true,
    });
    await appendTranscriptMessage(scope, {
      eventId: "large-answer",
      message: { role: "assistant", content: randomBytes(512 * 1024).toString("hex") },
    });
  });
  const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
  expect(database.walMaintenance.checkpoint()).toBe(true);
  const { enforce, inspect, kick } = budget(storePath);
  await expect(enforce()).resolves.toMatchObject(noWork);
  await expect(enforce()).resolves.toMatchObject({ freedBytes: 0 });
  const before = (await fs.promises.stat(database.path)).size;
  const anchor = readActiveTranscriptEntryAnchor({ ...scope, entryId: "large-answer" });
  assert(anchor);
  await expect(
    rewriteTranscriptMessageAtAnchor(anchor, () => ({
      role: "assistant",
      content: "short answer",
    })),
  ).resolves.toMatchObject({ message: { content: "short answer" } });
  expect(database.walMaintenance.checkpoint()).toBe(true);
  expect(
    Number(database.db.prepare("PRAGMA freelist_count").get()?.freelist_count),
  ).toBeGreaterThan(0);
  await expect(inspect()).resolves.toMatchObject({ wouldMutate: false });
  const now = Date.now() + 31 * 60_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  await kick(now);
  const after = (await fs.promises.stat(database.path)).size;
  expect(after).toBeLessThan(before);
  expect(database.db.prepare("PRAGMA freelist_count").get()?.freelist_count).toBe(0);
  expect(
    database.db
      .prepare("SELECT current_session_id FROM session_nodes WHERE session_key = ?")
      .get(scope.sessionKey),
  ).toEqual({ current_session_id: scope.sessionId });
});

it.each(["copy", "reader", "expired"])(
  "resumes bounded cold page reclamation only after a competing checkpoint (%s)",
  async (kind) => {
    const { options, database } = await fixture();
    traffic(database).run(Buffer.alloc(128 * 1024), 1);
    database.db.exec("DELETE FROM cache_entries WHERE scope = 'wal-proof'");
    expect(database.walMaintenance.checkpoint()).toBe(true);
    const checkpoint = database.walMaintenance.checkpointSnapshot!;
    const free = () => Number(database.db.prepare("PRAGMA freelist_count").get()?.freelist_count);
    const before = free();
    expect(before).toBeGreaterThan(8);
    const reclaimPages = vi.fn(async (maxPages?: number) =>
      database.walMaintenance.reclaimFreePages({ maxPages }),
    );
    reclaimPages.mockResolvedValueOnce({
      ...createSqliteWalReclamationResult(),
      checkpointCalls: 2,
      checkpointIncomplete: 2,
      checkpoint: {
        ...checkpoint,
        health: {
          ...checkpoint.health,
          state: "blocked",
          logFrames: kind === "reader" ? 4 : -1,
          checkpointedFrames: kind === "reader" ? 1 : -1,
        },
      },
    });
    const completed = await reclaimSqliteFreePages(options, undefined, {
      reclaimPages,
      maxElapsedMs: kind === "expired" ? 0 : 1_000,
      maxPages: 8,
    });
    expect(completed).toBe(kind === "copy");
    expect(reclaimPages).toHaveBeenCalledTimes(kind === "copy" ? 2 : 1);
    expect(before - free()).toBe(kind === "copy" ? 8 : 0);
  },
);

it("shares the checkpoint retry allowance between reclamation calls", async () => {
  const { options, database } = await fixture();
  const write = traffic(database);
  write.run(Buffer.of(1), 1);
  expect(database.walMaintenance.checkpoint()).toBe(true);
  const reader = openNodeSqliteDatabase(database.path, { readOnly: true });
  try {
    reader.exec("BEGIN");
    readTraffic(reader);
    write.run(Buffer.of(2), 2);
    const checkpointRetry = { remainingMs: 10 };
    const reclaimPages = vi.fn(async () => database.walMaintenance.reclaimFreePages());
    const retry = () =>
      reclaimSqliteFreePages(options, undefined, { reclaimPages, checkpointRetry });
    await expect(retry()).resolves.toBe(false);
    expect(reclaimPages).toHaveBeenCalledTimes(2);
    await expect(retry()).resolves.toBe(false);
    expect(reclaimPages).toHaveBeenCalledTimes(4);
    await expect(retry()).resolves.toBe(false);
    expect(reclaimPages).toHaveBeenCalledTimes(5);
    reader.exec("ROLLBACK");
    await expect(retry()).resolves.toBe(true);
  } finally {
    reader.close();
  }
});

it.each(["brief", "held"] as const)(
  "waits for a complete checkpoint between archive removals with a %s reader",
  async (kind) => {
    const { options, database, sessions, storePath } = await fixture("minimal", "wal-budget-busy-");
    const archiveBytes = 256 * 1024;
    const files = Array.from({ length: 12 }, (_, index) => {
      const name = `busy-${index}.jsonl.deleted.2020-01-01T00-00-00.000Z`;
      insertArchive(database, index, name);
      const file = path.join(sessions, name);
      fs.writeFileSync(file, Buffer.alloc(archiveBytes, 65 + index));
      return file;
    });
    expect(database.walMaintenance.checkpoint()).toBe(true);
    const initial = await measureSessionPhysicalDiskUsage(storePath);
    const maintenance = limit(
      initial.totalBytes - 1,
      initial.totalBytes - files.length * archiveBytes,
    );
    const { enforce } = budget(storePath, maintenance, options);
    const diagnostics = observePruning();
    const reader = openNodeSqliteDatabase(database.path, { readOnly: true });
    const databasePathKey = sqliteReaderDatabasePathKey(database.path);
    const removed = () => files.filter((file) => !fs.existsSync(file)).length;
    const blocked: number[] = [];
    let released = 0;
    const stop = onSqliteWalCheckpoint(({ databasePath, health }) => {
      if (databasePath !== databasePathKey) {
        return;
      }
      // Pin the next deletion after cleanup has already made progress.
      if (health.state === "complete" && !reader.isTransaction && removed() > 0) {
        reader.exec("BEGIN");
        reader.prepare("SELECT count(*) FROM session_transcript_archives").get();
      } else if (health.state === "blocked" && reader.isTransaction) {
        blocked.push(removed());
        // Keep the snapshot through both the truncate and passive probes.
        if (kind === "brief" && blocked.length % 2 === 0) {
          reader.exec("ROLLBACK");
          released++;
        }
      }
    });
    try {
      const result = await enforce();
      expect(result?.removedFiles).toBe(removed());
      expect(blocked.length).toBeGreaterThanOrEqual(2);
      if (kind === "brief") {
        expect(result?.deferredReason).toBeUndefined();
        expect(released).toBeGreaterThan(1);
        expect(removed()).toBe(files.length);
        expect(result?.totalBytesAfter).toBeLessThanOrEqual(maintenance.highWaterBytes!);
        expect(diagnostics.at(-1)).toMatchObject({ completed: true, checkpointIncomplete: 0 });
      } else {
        expect(reader.isTransaction).toBe(true);
        expect(result?.deferredReason).toBe("checkpoint-incomplete");
        expect(removed()).toBeGreaterThan(0);
        expect(removed()).toBeLessThan(files.length);
        expect(new Set(blocked)).toEqual(new Set([removed()]));
        expect(diagnostics.at(-1)).toMatchObject({ completed: false, checkpointIncomplete: 1 });
      }
    } finally {
      stop();
      if (reader.isTransaction) {
        reader.exec("ROLLBACK");
      }
      reader.close();
    }
  },
);

it("defers instead of parking when page cleanup stops at a blocked checkpoint", async () => {
  const { options, database, storePath } = await fixture("empty");
  const write = traffic(database);
  write.run(Buffer.alloc(1024 * 1024, 65), 1);
  database.db.exec("DELETE FROM cache_entries WHERE scope = 'wal-proof'");
  expect(database.walMaintenance.checkpoint()).toBe(true);
  const free = () => Number(database.db.prepare("PRAGMA freelist_count").get()?.freelist_count);
  const freeBefore = free();
  expect(freeBefore).toBeGreaterThan(64);
  const initial = await measureSessionPhysicalDiskUsage(storePath);
  const maintenance = limit(initial.totalBytes - 512 * 1024);
  const { kick } = budget(storePath, maintenance, options);
  const reader = openNodeSqliteDatabase(database.path, { readOnly: true });
  const databasePathKey = sqliteReaderDatabasePathKey(database.path);
  let pinned = false;
  const stop = onSqliteWalCheckpoint(({ databasePath, health }) => {
    if (databasePath !== databasePathKey || pinned || health.state !== "complete") {
      return;
    }
    if (free() < freeBefore) {
      // A turn lands and a reader pins the log after cleanup freed its first pages.
      pinned = true;
      write.run(Buffer.of(1), 2);
      reader.exec("BEGIN");
      readTraffic(reader);
      write.run(Buffer.of(2), 3);
    }
  });
  try {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    await kick(now);
    expect(pinned).toBe(true);
    expect(free()).toBeLessThan(freeBefore);
    expect(free()).toBeGreaterThan(0);
    expect(warn).toHaveBeenLastCalledWith(
      "session history disk budget deferred until a completed WAL checkpoint is observed",
      expect.objectContaining({ reason: "checkpoint-incomplete" }),
    );
    reader.exec("ROLLBACK");
    expect(database.walMaintenance.checkpoint()).toBe(true);
    await kick(now);
    expect(free()).toBe(0);
    expect((await measureSessionPhysicalDiskUsage(storePath)).totalBytes).toBeLessThanOrEqual(
      maintenance.maxDiskBytes!,
    );
  } finally {
    stop();
    if (reader.isTransaction) {
      reader.exec("ROLLBACK");
    }
    reader.close();
  }
});
