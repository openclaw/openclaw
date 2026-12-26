import { AsyncLocalStorage } from "node:async_hooks";
import * as timers from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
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
import {
  readSessionTranscriptIndexStatus,
  readTranscriptIndexBacklog,
} from "./session-transcript-projection-writer.js";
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
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
}));

const { observer, tempDirs } = fixtures.useReconcileTestRuntime();

it("repairs a late session while every session reader is busy", async () => {
  const stateDir = tempDirs.make("openclaw-projection-busy-readers-");
  const { options, scope } = fixtures.reconcileScope(stateDir, "zz-late");
  setRuntimeConfigSnapshot({});
  try {
    await fixtures.seedTranscript(scope, "late", "Late projection", null);
    await waitForSessionTranscriptIndexReconcile(options);
    const { db } = openOpenClawAgentDatabase(options);
    fixtures.seedScanBacklog(db, scope.sessionKey);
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
    await waitForSessionTranscriptIndexReconcile(options);
    await fixtures.closeReconcileDatabases();
    clearRuntimeConfigSnapshot();
  }
});

it("asks busy readers once per traversal and keeps a finished scan when a writer turn is lost", async () => {
  const stateDir = tempDirs.make("openclaw-projection-scan-reuse-");
  const { options, scope } = fixtures.reconcileScope(stateDir, "zz-late");
  setRuntimeConfigSnapshot({});
  try {
    await fixtures.seedTranscript(scope, "late", "Late projection", null);
    await waitForSessionTranscriptIndexReconcile(options);
    const { db, path } = openOpenClawAgentDatabase(options);
    fixtures.seedScanBacklog(db, scope.sessionKey);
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
    await waitForSessionTranscriptIndexReconcile(options);
    await fixtures.closeReconcileDatabases();
    clearRuntimeConfigSnapshot();
  }
});

it("observes foreground traversal completion while foreign writes continue", async () => {
  const stateDir = tempDirs.make("openclaw-projection-backlog-admission-");
  const { options, scope } = fixtures.reconcileScope(stateDir, "zz-late");
  setRuntimeConfigSnapshot({});
  let restoreDrain: (() => void) | undefined;
  try {
    await fixtures.seedTranscript(scope, "late", "Late projection", null);
    await waitForSessionTranscriptIndexReconcile(options);
    const { db } = openOpenClawAgentDatabase(options);
    fixtures.seedScanBacklog(db, scope.sessionKey);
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
              await expect(readSessionTranscriptIndexStatus(options)).resolves.toBe(true);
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
    await waitForSessionTranscriptIndexReconcile(options);
    await fixtures.closeReconcileDatabases();
    clearRuntimeConfigSnapshot();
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
    const stateDir = tempDirs.make("openclaw-projection-read-retirement-");
    const { options, scope } = fixtures.reconcileScope(stateDir, "retired-read");
    setRuntimeConfigSnapshot({});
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
        const readStatus = readiness.readSessionTranscriptProjectionStatus;
        using status = vi
          .spyOn(readiness, "readSessionTranscriptProjectionStatus")
          .mockImplementation(async (...args) => {
            const pending = await readStatus(...args);
            inspected.resolve();
            return pending;
          });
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
      await waitForSessionTranscriptIndexReconcile(options);
      await fixtures.closeReconcileDatabases();
      clearRuntimeConfigSnapshot();
    }
  },
  30_000,
);

it("settles pending sessions after background failure without retracting published readiness", async () => {
  const stateDir = tempDirs.make("openclaw-projection-publication-failure-");
  const { options, scope } = fixtures.reconcileScope(stateDir, "ready-first");
  const broken = { ...scope, sessionId: "broken-next", sessionKey: "agent:main:broken-next" };
  setRuntimeConfigSnapshot({});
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
    const terminal = createDeferred<"done" | "failed">();
    const observeTask = observer.onTask;
    observer.onTask = (task) => {
      observeTask?.(task);
      task.observeMessage((message) => {
        if (message.type === "done" || message.type === "failed") {
          terminal.resolve(message.type);
        }
      });
    };
    release = held.release;
    startSessionTranscriptIndexReconcile({ ...options, preferredSessionId: scope.sessionId });
    await held.paused;
    await expect(waitForSessionTranscriptProjection(scope)).resolves.toBeUndefined();
    const inspected = createDeferred();
    const readStatus = readiness.readSessionTranscriptProjectionStatus;
    using status = vi
      .spyOn(readiness, "readSessionTranscriptProjectionStatus")
      .mockImplementation(async (...args) => {
        const pending = await readStatus(...args);
        inspected.resolve();
        return pending;
      });
    const waiting = waitForSessionTranscriptProjection(broken);
    const failure = expect(waiting).resolves.toBeUndefined();
    await inspected.promise;
    release();
    await expect(terminal.promise).resolves.toBe("failed");
    await failure;
    expect(status).toHaveBeenCalledTimes(1);
    expect(fixtures.rebuildState(database.db, broken.sessionId)).toEqual({ needs_rebuild: 1 });
    await expect(waitForSessionTranscriptProjection(scope)).resolves.toBeUndefined();
  } finally {
    release?.();
    await waitForSessionTranscriptIndexReconcile(options);
    await fixtures.closeReconcileDatabases();
    clearRuntimeConfigSnapshot();
  }
}, 30_000);

it.each(["rewrite", "replacement", "json-update"] as const)(
  "publishes synchronous %s readiness before unrelated reconciliation finishes",
  async (producer) => {
    const stateDir = tempDirs.make("openclaw-projection-sync-ready-");
    const { options, scope } = fixtures.reconcileScope(stateDir, "sync-target");
    const unrelated = {
      ...scope,
      sessionId: "unrelated",
      sessionKey: "agent:main:unrelated",
    };
    setRuntimeConfigSnapshot({});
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
      const readStatus = readiness.readSessionTranscriptProjectionStatus;
      using status = vi
        .spyOn(readiness, "readSessionTranscriptProjectionStatus")
        .mockImplementation(async (...args) => {
          const pending = await readStatus(...args);
          inspected.resolve();
          return pending;
        });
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
      await waitForSessionTranscriptIndexReconcile(options);
      await fixtures.closeReconcileDatabases();
      clearRuntimeConfigSnapshot();
    }
  },
  30_000,
);
