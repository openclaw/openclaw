import { AsyncLocalStorage } from "node:async_hooks";
import * as timers from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import * as agentExecution from "../../state/openclaw-agent-execution.js";
import { ensureTranscriptV2Schema } from "../../state/openclaw-agent-transcript-v2-schema.js";
import { openOpenClawAgentSqliteWorkerStore } from "../../state/openclaw-agent-worker-store.js";
import { expectCollected } from "../../test-utils/retention.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import { resolveSqliteTranscriptScope } from "./session-accessor.sqlite-scope.js";
import {
  rewriteSqliteTranscriptEventRowsInTransaction,
  updateSqliteTranscriptEventJsonInTransaction,
} from "./session-accessor.sqlite-transcript-rewrite.js";
import { replaceSqliteTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import * as transcriptMaintenance from "./session-transcript-index-maintenance.js";
import * as transcriptIndex from "./session-transcript-index.js";
import type { TranscriptProjectionPublicationOperations } from "./session-transcript-projection-publication.worker.js";
import { readTranscriptIndexBacklog } from "./session-transcript-projection-writer.js";
import * as readiness from "./session-transcript-reconcile-readiness.js";
import * as fixtures from "./session-transcript-reconcile.fixtures.test-support.js";
import {
  isSessionTranscriptIndexReconcileRunning,
  reconcileSessionTranscriptIndexes,
  startSessionTranscriptIndexReconcile,
  waitForSessionTranscriptIndexReconcile,
  waitForSessionTranscriptProjection,
} from "./session-transcript-reconcile.js";
import { holdReconcileAck } from "./session-transcript-reconcile.test-support.js";

vi.mock("node:worker_threads", async () =>
  (await import("./session-transcript-reconcile.test-support.js")).createObservedWorkerThreads(),
);

const warn = vi.hoisted(() => vi.fn());
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      return name === "sessions/transcript-index" ? { ...logger, warn } : logger;
    },
  };
});

const { observer, tempDirs } = fixtures.useReconcileTestRuntime();

function readinessScope(name: string, sessionId: string) {
  const stateDir = tempDirs.make(`openclaw-projection-${name}-`);
  const { options, scope } = fixtures.reconcileScope(stateDir, sessionId);
  setRuntimeConfigSnapshot({});
  async function close() {
    await waitForSessionTranscriptIndexReconcile(options);
    await fixtures.closeReconcileDatabases();
    clearRuntimeConfigSnapshot();
  }
  return { options, scope, close };
}

async function seedLateBacklog(
  options: ReturnType<typeof fixtures.reconcileScope>["options"],
  scope: ReturnType<typeof fixtures.reconcileScope>["scope"],
) {
  await fixtures.seedTranscript(scope, "late", "Late projection", null);
  await waitForSessionTranscriptIndexReconcile(options);
  const database = openOpenClawAgentDatabase(options);
  fixtures.seedScanBacklog(database.db, scope.sessionKey);
  return database;
}

function observeStatus(inspected: () => void) {
  const readStatus = readiness.readSessionTranscriptProjectionStatus;
  return vi
    .spyOn(readiness, "readSessionTranscriptProjectionStatus")
    .mockImplementation(async (...args) => {
      const pending = await readStatus(...args);
      inspected();
      return pending;
    });
}

it("repairs a late session while every session reader is busy", async () => {
  const { options, scope, close } = readinessScope("busy-readers", "zz-late");
  try {
    const { db } = await seedLateBacklog(options, scope);
    db.exec(`INSERT INTO session_windows (session_id, session_key, created_at, updated_at)
      SELECT 'b' || session_id, session_key, 1, 1 FROM session_windows WHERE session_id LIKE 'a-%'
      UNION ALL
      SELECT 'c' || session_id, session_key, 1, 1 FROM session_windows WHERE session_id LIKE 'a-%'`);
    fixtures.markRebuild(db);
    const { sessionStoreLane } = await import("./session-transcript-worker-resources.js");
    using read = vi.spyOn(sessionStoreLane.pool, "runDatabaseRead").mockRejectedValue(
      new WorkerTaskError("worker task capacity reached", "overloaded", {
        capacityAvailable: createDeferred().promise,
      }),
    );
    await fixtures.expectReconciled(reconcileSessionTranscriptIndexes(options));
    expect(read).toHaveBeenCalled();
    expect(fixtures.rows(db, "SELECT needs_rebuild FROM session_transcript_index_state")).toEqual([
      { needs_rebuild: 0 },
    ]);
  } finally {
    await close();
  }
});

it("rebuilds an opened chat before scanning while every session reader is busy", async () => {
  const { options, scope, close } = readinessScope("busy-opened", "zz-opened");
  const clean = { ...scope, sessionId: "clean", sessionKey: "agent:main:clean" };
  try {
    for (const target of [scope, clean]) {
      await fixtures.seedTranscript(target, "seed", "Busy opened", null);
    }
    await waitForSessionTranscriptIndexReconcile(options);
    const { db } = openOpenClawAgentDatabase(options);
    const { sessionStoreLane } = await import("./session-transcript-worker-resources.js");
    using read = vi.spyOn(sessionStoreLane.pool, "runDatabaseRead").mockRejectedValue(
      new WorkerTaskError("worker task capacity reached", "overloaded", {
        capacityAvailable: createDeferred().promise,
      }),
    );
    const pendingAtScan: unknown[] = [];
    using _ = fixtures.interceptWorkerExecution((execute) => async (command, commandOptions) => {
      if (
        isRecord(command.input) &&
        isRecord(command.input.command) &&
        command.input.command.type === "listPendingSessions"
      ) {
        pendingAtScan.push(fixtures.rebuildState(db, scope.sessionId));
      }
      return await execute(command, commandOptions);
    });
    fixtures.markRebuild(db, scope.sessionId);
    await fixtures.expectReconciled(
      reconcileSessionTranscriptIndexes({ ...options, preferredSessionId: scope.sessionId }),
    );
    expect(read).not.toHaveBeenCalled();
    expect(pendingAtScan[0]).toEqual({ needs_rebuild: 0 });
    await expect(
      reconcileSessionTranscriptIndexes({ ...options, preferredSessionId: clean.sessionId }),
    ).resolves.toEqual({ reconciledSessions: 0 });
  } finally {
    await close();
  }
});

it.each([
  ["worker", "blocked", "stored"],
  ["worker", "failed", "shared"],
  ["native", "failed", "stored"],
] as const)(
  "rebuilds the opened chat first when the %s backlog scan is %s with %s history",
  async (runtime, scan, history) => {
    const { options, scope, close } = readinessScope("opened-first", "zz-opened");
    const other = { ...scope, sessionId: "a-other", sessionKey: "agent:main:a-other" };
    const gate = createDeferred();
    const scanning = createDeferred();
    const scanFailure = new Error("fixture backlog scan failed");
    const restore: Array<() => void> = [];
    try {
      for (const target of [scope, other]) {
        await fixtures.seedTranscript(target, "seed", "Opened chat", null);
      }
      await waitForSessionTranscriptIndexReconcile(options);
      const database = openOpenClawAgentDatabase(options);
      if (history === "shared") {
        runOpenClawAgentWriteTransaction(({ db }) => {
          ensureTranscriptV2Schema(db);
          db.prepare("DELETE FROM transcript_events WHERE session_id = ? AND seq > 0").run(
            scope.sessionId,
          );
          for (const table of [
            "session_transcript_active_events",
            "session_transcript_fts_rows",
            "session_transcript_index_state",
          ]) {
            db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(scope.sessionId);
          }
          db.prepare("INSERT INTO transcript_v2_heads (session_id) VALUES (?)").run(
            scope.sessionId,
          );
          db.prepare(`INSERT INTO transcript_v2_ranges (session_id, first_seq, end_seq, owner_id)
            SELECT ?, MIN(seq), MAX(seq) + 1, session_id FROM transcript_events
              WHERE session_id = ? AND seq > 0 GROUP BY session_id`).run(
            scope.sessionId,
            other.sessionId,
          );
        }, options);
      }
      fixtures.markRebuild(database.db);
      const holdScan = async () => {
        scanning.resolve();
        await gate.promise;
        if (scan === "failed") {
          throw scanFailure;
        }
      };
      if (runtime === "worker") {
        const spy = fixtures.interceptWorkerExecution(
          (execute) => async (command, commandOptions) => {
            if (
              isRecord(command.input) &&
              isRecord(command.input.command) &&
              command.input.command.type === "listPendingSessions"
            ) {
              await holdScan();
            }
            return await execute(command, commandOptions);
          },
        );
        restore.push(() => spy.mockRestore());
      } else {
        const support = vi
          .spyOn(agentExecution, "supportsOpenClawAgentDatabaseExecution")
          .mockReturnValue(false);
        const list = vi
          .spyOn(transcriptIndex, "listSessionsNeedingTranscriptIndexReconcile")
          .mockImplementation(() => {
            scanning.resolve();
            throw scanFailure;
          });
        restore.push(
          () => support.mockRestore(),
          () => list.mockRestore(),
        );
      }
      const worklists: string[][] = [];
      observer.onTask = ({ input }) => {
        if (input.mode === "disk") {
          worklists.push([...input.sessionIds]);
        }
      };
      startSessionTranscriptIndexReconcile({ ...options, preferredSessionId: scope.sessionId });
      await scanning.promise;
      expect(fixtures.rebuildState(database.db, scope.sessionId)).toEqual({ needs_rebuild: 0 });
      expect(fixtures.projectionSnapshot(database.db, scope.sessionId).fts).toMatchObject([
        { message_id: "seed", text: "Opened chat" },
      ]);
      expect(fixtures.rebuildState(database.db, other.sessionId)).toEqual({ needs_rebuild: 1 });
      await expect(waitForSessionTranscriptProjection(scope)).resolves.toBeUndefined();
      gate.resolve();
      await waitForSessionTranscriptIndexReconcile(options);
      expect(worklists).toEqual(
        scan === "failed" ? [[scope.sessionId]] : [[scope.sessionId], [other.sessionId]],
      );
      expect(fixtures.rebuildState(database.db, other.sessionId)).toEqual({
        needs_rebuild: scan === "failed" ? 1 : 0,
      });
    } finally {
      gate.resolve();
      await waitForSessionTranscriptIndexReconcile(options);
      restore.forEach((undo) => undo());
      await close();
    }
  },
);

it("reports failed lease cleanup even after the opened chat was published", async () => {
  const { options, scope, close } = readinessScope("opened-lease", "opened");
  try {
    await fixtures.seedTranscript(scope, "seed", "Opened chat", null);
    await waitForSessionTranscriptIndexReconcile(options);
    const { db } = openOpenClawAgentDatabase(options);
    fixtures.markRebuild(db, scope.sessionId);
    observer.onTask = ({ observeMessage }) => {
      observeMessage((message) => {
        if (message.type === "lease-released") {
          Object.assign(message, { type: "lease-release-failed", error: "private-note" });
        }
      });
    };
    await expect(
      reconcileSessionTranscriptIndexes({ ...options, preferredSessionId: scope.sessionId }),
    ).rejects.toThrow(
      /^Transcript lease cleanup incomplete; restart OpenClaw before deleting this agent$/,
    );
    expect(fixtures.rebuildState(db, scope.sessionId)).toEqual({ needs_rebuild: 0 });
  } finally {
    await close();
  }
});

it.each(["planner", "publication"] as const)(
  "keeps rebuilding healthy chats without logging damaged data after %s failure",
  async (failure) => {
    const { options, scope, close } = readinessScope("opened-broken", "a");

    try {
      for (const sessionId of ["a", "b", "broken", "c"]) {
        await fixtures.seedTranscript(
          { ...scope, sessionId, sessionKey: `agent:main:${sessionId}` },
          "seed",
          "Opened broken",
          null,
        );
      }
      await waitForSessionTranscriptIndexReconcile(options);
      const database = openOpenClawAgentDatabase(options);
      fixtures.markRebuild(database.db);
      if (failure === "planner") {
        database.db
          .prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = ? AND seq = 1")
          .run('{"text": private-note}', "broken");
      }
      using _ = fixtures.interceptWorkerExecution((execute) => async (command, commandOptions) => {
        if (
          failure === "publication" &&
          isRecord(command.input) &&
          isRecord(command.input.command) &&
          command.input.command.type === "finalize" &&
          isRecord(command.input.command.input) &&
          isRecord(command.input.command.input.plan) &&
          command.input.command.input.plan.sessionId === "broken"
        ) {
          throw new Error("Invalid JSON: private-note");
        }
        return await execute(command, commandOptions);
      });
      warn.mockClear();
      const failures: string[] = [];
      observer.onTask = (task) => {
        task.observeMessage((message) => {
          if (message.type === "failed") {
            failures.push(message.error);
          }
        });
      };
      startSessionTranscriptIndexReconcile({ ...options, preferredSessionId: "broken" });
      await waitForSessionTranscriptIndexReconcile(options);
      for (const sessionId of ["a", "b", "c"]) {
        expect(fixtures.rebuildState(database.db, sessionId)).toEqual({ needs_rebuild: 0 });
      }
      expect(fixtures.rebuildState(database.db, "broken")).toEqual({ needs_rebuild: 1 });
      if (failure === "planner") {
        expect(failures).toEqual(Array(2).fill("Saved transcript contains invalid JSON"));
      }
      expect(warn.mock.calls).toEqual([
        ["Opened session transcript rebuild failed; continuing with other sessions"],
        ["Session transcript reconcile failed"],
      ]);
      expect(isSessionTranscriptIndexReconcileRunning(options)).toBe(false);
    } finally {
      await close();
    }
  },
);

it("asks busy readers once per traversal and keeps a finished scan when a writer turn is lost", async () => {
  const { options, scope, close } = readinessScope("scan-reuse", "zz-late");
  try {
    const { path } = await seedLateBacklog(options, scope);
    const at = (after: string) => ({
      sessionIds: [],
      hasMore: true,
      traversalComplete: false,
      traversal: {
        schemaVersion: 1,
        completedTraversals: 0,
        position: { after, siblingWriteRevision: 0 },
      },
    });
    const lostTurn = { sessionIds: [], hasMore: true, traversalComplete: false };
    const done = { sessionIds: [], hasMore: false, traversalComplete: true };
    const scansSeen = async (replies: object[]) => {
      const scans: unknown[] = [];
      const executeExisting = async (command: { input: { scan?: { end: boolean } } }) => {
        scans.push(command.input.scan?.end);
        return { value: replies.shift() };
      };
      await readTranscriptIndexBacklog(
        { ...options, path },
        { executeExisting } as never,
        () => {},
        new AbortController().signal,
      );
      return scans;
    };
    const { sessionStoreLane } = await import("./session-transcript-worker-resources.js");
    using read = vi.spyOn(sessionStoreLane.pool, "runDatabaseRead");
    // Other readers share this pool, so count only the index scans.
    const scanReads = () =>
      read.mock.calls.filter(([, request]) => request?.diagnosticOperation === "projection-scan");
    expect(await scansSeen([at("a-000"), lostTurn, done])).toEqual([undefined, true, true]);
    expect(scanReads()).toHaveLength(1);
    read.mockClear();
    // Without a capacity signal each scan makes one attempt, so the count does not depend on timers.
    read.mockRejectedValue(new WorkerTaskError("worker task capacity reached", "overloaded"));
    expect(await scansSeen([at("a-000"), at("a-050"), at("a-100"), done])).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(scanReads()).toHaveLength(1);
  } finally {
    await close();
  }
});

it("observes foreground traversal completion while foreign writes continue", async () => {
  const { options, scope, close } = readinessScope("backlog-admission", "zz-late");
  let restoreDrain: (() => void) | undefined;
  let closePeer: (() => Promise<void>) | undefined;
  try {
    const { db, path } = await seedLateBacklog(options, scope);
    const execution = await agentExecution.captureOpenClawAgentDatabaseExecutionAsync(options);
    const peer =
      await openOpenClawAgentSqliteWorkerStore<TranscriptProjectionPublicationOperations>(
        { ...options, path },
        { execution },
        {
          moduleUrl: resolveRuntimeWorkerUrl(
            runtimeProcessEntrypoints.sessionTranscriptProjectionPublication,
          ),
          input: undefined,
        },
      );
    closePeer = async () => {
      await peer.close();
      await execution.release();
    };
    fixtures.markRebuild(db);
    const foreignCommit = db.prepare(
      "UPDATE session_windows SET updated_at = updated_at + 1 WHERE session_id = 'a-000'",
    );
    let dispatched = false;
    let foreground = false;
    let foregroundCompletions = 0;
    let preflightBatches = 0;
    let receipt:
      | Awaited<ReturnType<typeof transcriptMaintenance.drainTranscriptIndexStatus>>
      | undefined;
    let firstTraversal: NonNullable<typeof receipt>["traversal"];
    const drainStatus = transcriptMaintenance.drainTranscriptIndexStatus;
    const drain = vi
      .spyOn(transcriptMaintenance, "drainTranscriptIndexStatus")
      .mockImplementation(async (maintain, previousTraversal) => {
        if (foreground) {
          const result = await drainStatus(maintain, previousTraversal);
          expect(result).toMatchObject({ hasMore: true, traversalComplete: true });
          foregroundCompletions++;
          return result;
        }
        const next = async () => {
          if (!dispatched) {
            if (++preflightBatches > 8) {
              throw new Error("Projection planning waited for foreign writes to stop");
            }
            foreignCommit.run();
          }
          receipt = await maintain();
          if (!dispatched) {
            foreignCommit.run();
            foreground = true;
            try {
              await expect(
                readTranscriptIndexBacklog(
                  { ...options, path },
                  peer,
                  () => {},
                  new AbortController().signal,
                ),
              ).resolves.toMatchObject({ sessionIds: [scope.sessionId] });
            } finally {
              foreground = false;
            }
          }
          return receipt;
        };
        if (preflightBatches === 0) {
          const first = await next();
          const { traversal, ...status } = first;
          expect(status).toEqual({ sessionIds: [], hasMore: true, traversalComplete: false });
          expect(traversal).toBeDefined();
          firstTraversal = traversal;
          return first;
        }
        return drainStatus(next, previousTraversal);
      });
    restoreDrain = () => drain.mockRestore();
    const worklists: string[][] = [];
    observer.onTask = ({ input }) => {
      if (input.mode === "disk") {
        expect(drain.mock.calls.length).toBeGreaterThanOrEqual(2);
        const { traversal, ...status } = receipt!;
        expect(status).toEqual({
          sessionIds: [scope.sessionId],
          hasMore: true,
          traversalComplete: false,
        });
        expect(traversal?.completedTraversals).toBeGreaterThan(firstTraversal!.completedTraversals);
        expect(foregroundCompletions).toBeGreaterThan(0);
        dispatched = true;
        worklists.push([...input.sessionIds]);
      }
    };
    await fixtures.expectReconciled(reconcileSessionTranscriptIndexes(options));
    expect(worklists).toEqual([[scope.sessionId]]);
    expect(fixtures.rows(db, "SELECT needs_rebuild FROM session_transcript_index_state")).toEqual([
      { needs_rebuild: 0 },
    ]);
  } finally {
    restoreDrain?.();
    observer.onTask = undefined;
    await closePeer?.();
    await close();
  }
});

it.each([
  "waiting-for-publication",
  "publication-cancel",
  "queued-status",
  "during-close",
] as const)(
  "preserves readiness lifetime and cancellation across %s",
  async (boundary) => {
    const { options, scope, close } = readinessScope("read-retirement", "retired-read");
    let resume: (() => void) | undefined;
    try {
      await fixtures.seedTranscript(scope, "seed", "Read owner", null);
      await waitForSessionTranscriptIndexReconcile(options);
      const database = openOpenClawAgentDatabase(options);
      fixtures.markRebuild(database.db);
      const held = holdReconcileAck(observer, "plan-start");
      resume = held.release;
      startSessionTranscriptIndexReconcile(options);
      await held.paused;
      const retire = async () => {
        const closing = closeOpenClawAgentDatabasesAsync();
        observer.onTask = undefined;
        resume?.();
        await closing;
        await waitForSessionTranscriptIndexReconcile(options);
      };
      if (boundary === "during-close") {
        observer.onTask = undefined;
        const closing = closeOpenClawAgentDatabasesAsync();
        const readinessOptions = { ...options, path: database.path };
        await expect(
          readiness.readSessionTranscriptProjectionStatus(readinessOptions, scope.sessionId),
        ).resolves.toBe(false);
        const controller = new AbortController();
        const reason = new Error("cancel projection status during close");
        controller.abort(reason);
        await expect(
          readiness.readSessionTranscriptProjectionStatus(
            readinessOptions,
            scope.sessionId,
            controller.signal,
          ),
        ).rejects.toMatchObject({ name: "AbortError", cause: reason });
        expect(() => startSessionTranscriptIndexReconcile(options)).not.toThrow();
        let settled = false;
        const waiting = waitForSessionTranscriptProjection(scope).then(() => {
          settled = true;
        });
        await timers.setImmediate();
        expect(settled).toBe(false);
        resume?.();
        await closing;
        await waiting;
      } else if (boundary === "queued-status") {
        const { sessionStoreLane } = await import("./session-transcript-worker-resources.js");
        const storePool = sessionStoreLane.pool;
        const { withSessionHistoryWorkerDatabase } =
          await import("./session-transcript-worker-runtime.js");
        const preparing = createDeferred();
        const releasePreparation = createDeferred();
        const queued = createDeferred();
        const run = storePool.run.bind(storePool);
        const capacity = storePool.getSnapshot().maxWorkers;
        let submissions = 0;
        let enteredCount = 0;
        using _ = vi.spyOn(storePool, "run").mockImplementation((input, taskOptions) => {
          if (submissions++ >= capacity) {
            const pending = run(input, taskOptions);
            queued.resolve();
            return pending;
          }
          return run(async () => {
            if (++enteredCount === capacity) {
              preparing.resolve();
            }
            await releasePreparation.promise;
            return typeof input === "function" ? await input() : input;
          }, taskOptions);
        });
        const blockers = Array.from({ length: capacity }, () =>
          withSessionHistoryWorkerDatabase(
            options,
            (owner) => owner.readProjectionStatus({ env: options.env, sessionId: scope.sessionId }),
            sessionStoreLane,
          ),
        );
        const controller = new AbortController();
        const reason = new Error("cancel queued projection status");
        let ready: Promise<{ kind: "resolved" } | { kind: "rejected"; error: unknown }> | undefined;
        try {
          await awaitGateBeforeSettlement(
            preparing.promise,
            Promise.all(blockers),
            "Projection reads settled before filling the worker pool",
          );
          ready = waitForSessionTranscriptProjection(scope, controller.signal).then(
            () => ({ kind: "resolved" as const }),
            (error: unknown) => ({ kind: "rejected" as const, error }),
          );
          await queued.promise;
          expect(storePool.getSnapshot()).toMatchObject({
            activeTasks: capacity,
            pendingTasks: capacity + 1,
          });
          controller.abort(reason);
          expect(storePool.getSnapshot()).toMatchObject({
            activeTasks: capacity,
            pendingTasks: capacity,
          });
          await expect(ready).resolves.toMatchObject({
            kind: "rejected",
            error: { name: "AbortError", cause: reason },
          });
        } finally {
          releasePreparation.resolve();
          const outcomes = await Promise.allSettled([...blockers, ready]);
          for (const outcome of outcomes.slice(0, capacity)) {
            expect(outcome).toMatchObject({ status: "fulfilled", value: true });
          }
        }
      } else {
        const inspected = createDeferred();
        using status = observeStatus(inspected.resolve);
        if (boundary === "publication-cancel") {
          const requestContext = new AsyncLocalStorage<object>();
          const cancelReader = async () => {
            const context = {};
            const controller = new AbortController();
            const waiting = requestContext.run(context, () =>
              waitForSessionTranscriptProjection(scope, controller.signal),
            );
            await inspected.promise;
            await timers.setImmediate();
            const reason = new Error("cancel projection publication wait");
            controller.abort(reason);
            let aborted = false;
            try {
              await waiting;
            } catch (error) {
              aborted =
                error instanceof Error && error.name === "AbortError" && error.cause === reason;
            }
            return { cancelled: new WeakRef(context), aborted };
          };
          const { cancelled, aborted } = await cancelReader();
          expect(aborted).toBe(true);
          expect(status).toHaveBeenCalledTimes(1);
          status.mockClear();
          await expectCollected(cancelled);
          expect(isSessionTranscriptIndexReconcileRunning(options)).toBe(true);
        } else {
          const waiting = waitForSessionTranscriptProjection(scope);
          await inspected.promise;
          const closing = retire();
          await expect(waiting).resolves.toBeUndefined();
          await closing;
          expect(status).toHaveBeenCalledTimes(1);
        }
      }
    } finally {
      resume?.();
      await close();
    }
  },
  30_000,
);

it("settles pending sessions after background failure without retracting published readiness", async () => {
  const { options, scope, close } = readinessScope("publication-failure", "ready-first");
  const broken = { ...scope, sessionId: "broken-next", sessionKey: "agent:main:broken-next" };
  let release: (() => void) | undefined;
  try {
    for (const target of [scope, broken]) {
      await fixtures.seedTranscript(target, "seed", "Publication failure", null);
    }
    await waitForSessionTranscriptIndexReconcile(options);
    const database = openOpenClawAgentDatabase(options);
    for (const target of [scope, broken]) {
      fixtures.markRebuild(database.db, target.sessionId);
    }
    database.db
      .prepare("UPDATE transcript_events SET event_json = '{' WHERE session_id = ? AND seq = 1")
      .run(broken.sessionId);
    const held = holdReconcileAck(observer, "plan-finish", scope.sessionId);
    const failed = createDeferred();
    const observeTask = observer.onTask;
    observer.onTask = (task) => {
      observeTask?.(task);
      task.observeMessage((message) => {
        if (message.type === "failed") {
          failed.resolve();
        }
      });
    };
    release = held.release;
    startSessionTranscriptIndexReconcile({ ...options, preferredSessionId: scope.sessionId });
    await held.paused;
    await expect(waitForSessionTranscriptProjection(scope)).resolves.toBeUndefined();
    const inspected = createDeferred();
    using status = observeStatus(inspected.resolve);
    const waiting = waitForSessionTranscriptProjection(broken);
    const failure = expect(waiting).resolves.toBeUndefined();
    await inspected.promise;
    release();
    await failed.promise;
    await failure;
    expect(status).toHaveBeenCalledTimes(1);
    expect(fixtures.rebuildState(database.db, broken.sessionId)).toEqual({ needs_rebuild: 1 });
    await expect(waitForSessionTranscriptProjection(scope)).resolves.toBeUndefined();
  } finally {
    release?.();
    await close();
  }
}, 30_000);

it.each(["rewrite", "replacement", "json-update"] as const)(
  "publishes synchronous %s readiness before unrelated reconciliation finishes",
  async (producer) => {
    const { options, scope, close } = readinessScope("sync-ready", "sync-target");
    const unrelated = {
      ...scope,
      sessionId: "unrelated",
      sessionKey: "agent:main:unrelated",
    };
    let release: (() => void) | undefined;
    try {
      for (const target of [scope, unrelated]) {
        await fixtures.seedTranscript(target, "seed", "Synchronous projection", null);
      }
      await waitForSessionTranscriptIndexReconcile(options);
      const database = openOpenClawAgentDatabase(options);
      const events = loadTranscriptEventsFromDatabase(database, scope.sessionId);
      for (const target of [scope, unrelated]) {
        fixtures.markRebuild(database.db, target.sessionId);
      }
      const held = holdReconcileAck(observer, "plan-start", unrelated.sessionId);
      release = held.release;
      startSessionTranscriptIndexReconcile({ ...options, preferredSessionId: unrelated.sessionId });
      await held.paused;
      const inspected = createDeferred();
      using status = observeStatus(inspected.resolve);
      let settled = false;
      const waiting = waitForSessionTranscriptProjection(scope).then(() => {
        settled = true;
      });
      await inspected.promise;
      await timers.setTimeout(40);
      expect(settled).toBe(false);
      expect(status).toHaveBeenCalledTimes(1);
      runOpenClawAgentWriteTransaction((current) => {
        if (producer === "replacement") {
          replaceSqliteTranscriptEventsInTransaction(
            current,
            resolveSqliteTranscriptScope(scope),
            events,
          );
        } else if (producer === "json-update") {
          updateSqliteTranscriptEventJsonInTransaction(current, scope.sessionId, [
            { seq: 1, eventJson: JSON.stringify(events[1]!) },
          ]);
        } else {
          const event = events[1]!;
          rewriteSqliteTranscriptEventRowsInTransaction(
            current,
            resolveSqliteTranscriptScope(scope),
            [{ seq: 1, event, expectedEventJson: JSON.stringify(event) }],
          );
        }
      }, options);
      await waiting;
      expect(status).toHaveBeenCalledTimes(1);
      expect(isSessionTranscriptIndexReconcileRunning(options)).toBe(true);
      expect(fixtures.rebuildState(database.db, unrelated.sessionId)).toEqual({ needs_rebuild: 1 });
    } finally {
      release?.();
      await close();
    }
  },
  30_000,
);
