import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, expect, it, vi } from "vitest";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { statIfExists } from "../../infra/path-existence.js";
import { getTrackedWorkerLifecycleSnapshot } from "../../infra/worker-cpu.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withOpenClawAgentDatabaseWrite } from "../../state/openclaw-agent-db-write.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { runOpenClawAgentWorkerWrite } from "../../state/openclaw-agent-write-admission.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { loadSqliteTrajectoryRuntimeEvents } from "../../trajectory/runtime-store.sqlite.js";
import {
  appendSqliteTrajectoryRuntimeEvents,
  createTrajectoryEvent,
} from "../../trajectory/runtime-store.test-support.js";
import { resolveSessionArtifactDirectory } from "./paths.js";
import * as archiveWorkers from "./session-accessor.sqlite-archive.js";
import { loadTranscriptEventsSync } from "./session-accessor.sqlite-read.js";
import * as sessionScope from "./session-accessor.sqlite-scope.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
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
} from "./session-cold-storage.test-support.js";
import { waitForSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";

afterEach(() => vi.restoreAllMocks());

it.each(["cold-batch", "cold-sweep", "cold-maintain"])(
  "lets a foreground write pass a queued %s on the same store",
  async (kind) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const fixture = await createSessionColdStorageFixture(
        state.statePath("archive-order.sqlite"),
      );
      const expected = fixture.snapshot();
      const input = { config: maintenanceConfig(fixture.options.path) };
      if (kind === "cold-maintain") {
        expect((await runSessionColdStorageMaintenance(input)).archivedTranscripts).toBe(1);
      }
      const writerScope = { ...fixture.scope, sessionId: currentId };
      const trace = createTrajectoryEvent({
        type: "archive-interleave",
        sessionId: currentId,
        seq: 0,
      });
      trace.sessionKey = writerScope.sessionKey;
      const order: string[] = [];
      const write = sessionScope.runExclusiveSqliteSessionWrite;
      vi.spyOn(sessionScope, "runExclusiveSqliteSessionWrite").mockImplementation(
        async (scope, run, operation, diagnostics, ...rest) => {
          if (diagnostics?.kind !== kind || order.length > 0) {
            return write(scope, run, operation, diagnostics, ...rest);
          }
          const enteredGate = createEnteredGate();
          const held = runOpenClawAgentWorkerWrite(fixture.options, enteredGate.wait);
          await enteredGate.entered;
          const cleanup = write(
            scope,
            async () => {
              order.push(kind);
              return run();
            },
            operation,
            diagnostics,
            ...rest,
          );
          const foreground = withOpenClawAgentDatabaseWrite(
            fixture.options,
            () => {
              order.push("foreground");
              appendSqliteTrajectoryRuntimeEvents(writerScope, [trace]);
            },
            fixture.database(),
          );
          enteredGate.release();
          const [, result] = await Promise.all([held, cleanup, foreground]);
          return result;
        },
      );
      const result = await runSessionColdStorageMaintenance(input);
      expect(order).toEqual(["foreground", kind]);
      expect(result.archivedTranscripts).toBe(kind === "cold-maintain" ? 0 : 1);
      await restoreSessionColdTranscript(fixture.scope);
      expect(fixture.snapshot()).toEqual(expected);
      expect((await loadSqliteTrajectoryRuntimeEvents(writerScope)).map((row) => row.type)).toEqual(
        ["archive-interleave"],
      );
    }),
);

it("bounds restore reservations and lets a foreground writer finish before hot publication", async () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const fixture = await createSessionColdStorageFixture(state.statePath("restore.sqlite"));
    await replaceTranscriptEvents(
      fixture.scope,
      Array.from({ length: 10_000 }, (_, index) => ({
        type: "message",
        id: `restore-${index}`,
        parentId: index ? `restore-${index - 1}` : null,
        message: { role: "user", content: "synthetic restoration payload ".repeat(150) },
      })),
    );
    await waitForSessionTranscriptIndexReconcile(fixture.options);
    fixture
      .database()
      .prepare(
        "UPDATE session_windows SET updated_at=1, transcript_updated_at=1 WHERE session_id=?",
      )
      .run(historicalId);
    const expected = fixture.snapshot();
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(fixture.options.path) });
    const holds: number[] = [];
    const writes: Promise<void>[] = [];
    let foregroundSawCold = false;
    const originalWorker = archiveWorkers.runSqliteTranscriptArchiveWorkerOperation;
    vi.spyOn(archiveWorkers, "runSqliteTranscriptArchiveWorkerOperation").mockImplementation(
      (params) => {
        if (
          params.expectedMessageType !== "reclaimed" ||
          params.diagnostics?.kind !== "cold-restore"
        ) {
          return originalWorker(params);
        }
        return originalWorker({
          ...params,
          withWriteAdmission: (run, diagnostics, operation) =>
            params.withWriteAdmission(
              async (refusal) => {
                const started = performance.now();
                try {
                  return await run(refusal);
                } finally {
                  holds.push(performance.now() - started);
                  if (
                    writes.length === 0 &&
                    readSessionColdTranscript(fixture.database(), historicalId) &&
                    fixture
                      .database()
                      .prepare(
                        "SELECT event_json IS NOT NULL OR event_zstd IS NOT NULL AS restored FROM transcript_events WHERE session_id=? AND seq=0",
                      )
                      .get(historicalId)?.restored === 1
                  ) {
                    const write = withOpenClawAgentDatabaseWrite(
                      fixture.options,
                      () => {
                        foregroundSawCold = Boolean(
                          readSessionColdTranscript(fixture.database(), historicalId),
                        );
                        const trace = createTrajectoryEvent({
                          type: "restore-interleave",
                          sessionId: currentId,
                          seq: 0,
                        });
                        appendSqliteTrajectoryRuntimeEvents(
                          { ...fixture.scope, sessionId: currentId },
                          [trace],
                        );
                      },
                      fixture.database(),
                    );
                    void write.catch(() => {});
                    writes.push(write);
                  }
                }
              },
              diagnostics,
              operation,
            ),
        });
      },
    );
    await restoreSessionColdTranscript(fixture.scope);
    await Promise.all(writes);
    expect(Math.max(...holds)).toBeLessThan(1_000);
    expect(foregroundSawCold).toBe(true);
    expect(fixture.snapshot()).toEqual(expected);
  }));

const measureAdmission = process.env.OPENCLAW_COLD_WRITER_BENCH === "1";
it.each(measureAdmission ? [0, 1, 2, 3, 4, 5] : [0])(
  "queues a borrowed foreground write while a cold Worker owns admission (%i)",
  async () =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const storePath = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
      const fixture = await createSessionColdStorageFixture(storePath);
      const writerScope = { ...fixture.scope, sessionId: currentId };
      const currentBefore = loadTranscriptEventsSync(writerScope);
      const expectedDatabase = fixture.database();
      if (measureAdmission) {
        expectedDatabase.exec(`
        WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<12000)
        INSERT INTO session_nodes(session_key,current_session_id,entry_json,updated_at,entry_valid,has_optional_references)
        SELECT 'agent:main:other-'||i, 'other-'||i,
          json_object('sessionId','other-'||i,'updatedAt',1,'previousSessionId','older-'||i,'label',printf('%01024d',i)),1,1,1 FROM n`);
      }
      let start = 0;
      let wait = 0;
      let hold = 0;
      const writes: Promise<void>[] = [];
      let foregroundEntered = false;
      let enteredBeforeAuthorization: boolean | undefined;
      const trace = createTrajectoryEvent({ type: "proof", sessionId: currentId, seq: 0 });
      trace.sessionKey = writerScope.sessionKey;
      const foregroundWrite = () => {
        wait = performance.now() - start;
        foregroundEntered = true;
        appendSqliteTrajectoryRuntimeEvents(writerScope, [trace]);
      };
      const queueWrite = () => {
        const write = withOpenClawAgentDatabaseWrite(
          fixture.options,
          foregroundWrite,
          expectedDatabase,
        );
        void write.catch(() => {});
        writes.push(write);
        enteredBeforeAuthorization = foregroundEntered;
      };
      const originalWorker = archiveWorkers.runSqliteTranscriptArchiveWorkerOperation;
      vi.spyOn(archiveWorkers, "runSqliteTranscriptArchiveWorkerOperation").mockImplementation(
        (params) => {
          if (
            params.expectedMessageType !== "reclaimed" ||
            params.diagnostics?.kind !== "cold-batch" ||
            writes.length > 0
          ) {
            return originalWorker(params);
          }
          let inWriteAdmission: ReturnType<typeof AsyncLocalStorage.snapshot> | undefined;
          return originalWorker({
            ...params,
            withWriteAdmission: (run, diagnostics, operation) =>
              params.withWriteAdmission(
                (refusal) => {
                  inWriteAdmission = AsyncLocalStorage.snapshot();
                  if (!measureAdmission) {
                    return run(refusal);
                  }
                  start = performance.now();
                  queueWrite();
                  return run(refusal).finally(() => {
                    hold = performance.now() - start;
                  });
                },
                diagnostics,
                operation,
              ),
            onCommitRequest: () => {
              if (!inWriteAdmission) {
                throw new Error("Cold Worker requested commit without writer admission");
              }
              if (!measureAdmission) {
                inWriteAdmission(queueWrite);
              }
              params.onCommitRequest();
            },
          });
        },
      );
      const t0 = performance.now();
      const [maintenance] = await Promise.allSettled([
        runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) }),
      ]);
      const outcomes = await Promise.allSettled(writes);
      if (measureAdmission) {
        console.log("WRITER_BENCH", JSON.stringify({ wait, hold, total: performance.now() - t0 }));
      }
      expect(maintenance).toEqual({
        status: "fulfilled",
        value: { archivedTranscripts: 1, externalizedTranscripts: 0 },
      });
      expect({ enteredBeforeAuthorization, foregroundEntered, outcomes }).toEqual({
        enteredBeforeAuthorization: false,
        foregroundEntered: true,
        outcomes: [{ status: "fulfilled", value: undefined }],
      });
      expect((await loadSqliteTrajectoryRuntimeEvents(writerScope)).map((row) => row.type)).toEqual(
        ["proof"],
      );
      expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeDefined();
      expect(loadTranscriptEventsSync(writerScope)).toEqual(currentBefore);
    }),
);

it.each(["reference", "file"])(
  "retains hot history when a %s changes while awaiting archive admission",
  async (change) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const storePath = state.statePath("agents", "main", "agent", "openclaw-agent.sqlite");
      const fixture = await createSessionColdStorageFixture(storePath);
      const original = archiveWorkers.runSqliteTranscriptArchiveWorkerOperation;
      let changed = false;
      vi.spyOn(archiveWorkers, "runSqliteTranscriptArchiveWorkerOperation").mockImplementation(
        (params) => {
          if (
            params.expectedMessageType !== "reclaimed" ||
            params.diagnostics?.kind !== "cold-batch"
          ) {
            return original(params);
          }
          return original({
            ...params,
            withWriteAdmission: async (...args) => {
              if (!changed) {
                changed = true;
                if (change === "file") {
                  const directory = path.join(resolveSessionArtifactDirectory(storePath), "cold");
                  const [name] = await fs.readdir(directory);
                  await fs.writeFile(path.join(directory, name!), "damaged");
                } else {
                  runOpenClawAgentWriteTransaction(({ db }) => {
                    db.prepare(
                      "UPDATE session_nodes SET entry_json = ?, has_optional_references = 1 WHERE session_key = ?",
                    ).run(
                      JSON.stringify({
                        sessionId: currentId,
                        updatedAt: 1,
                        previousSessionId: historicalId,
                      }),
                      fixture.scope.sessionKey,
                    );
                  }, fixture.options);
                }
              }
              return params.withWriteAdmission(...args);
            },
          });
        },
      );
      const pass = runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) });
      if (change === "file") {
        await expect(pass).rejects.toThrow("Cold archive changed before publication");
      } else {
        await expect(pass).resolves.toMatchObject({ archivedTranscripts: 0 });
      }
      expect(changed).toBe(true);
      expect(readSessionColdTranscript(fixture.database(), historicalId)).toBeUndefined();
      expect(fixture.snapshot().events).toEqual(fixture.original.events);
    }),
);

it("releases only the idle archive carrier under pressure across two stores", async () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const first = await createSessionColdStorageFixture(state.statePath("first.sqlite"));
    const second = await createSessionColdStorageFixture(state.statePath("second.sqlite"));
    const expectSweep = (fixture: typeof first, archivedTranscripts: number) =>
      expect(
        runSessionColdStorageMaintenance({ config: maintenanceConfig(fixture.scope.storePath) }),
      ).resolves.toEqual({ archivedTranscripts, externalizedTranscripts: 0 });
    const lifecycle = () =>
      getTrackedWorkerLifecycleSnapshot().workerLifecycle.find(
        ({ script }) => script === "session-accessor.sqlite-archive.worker.js",
      );
    const pressureRetirements = () =>
      lifecycle()?.retired.find(({ reason }) => reason === "memory_pressure")?.count ?? 0;
    const retired = pressureRetirements();
    const before = lifecycle()?.started ?? 0;
    const pressure = channel("openclaw.memory.critical");
    const started = () => (lifecycle()?.started ?? 0) - before;
    const clock = vi.spyOn(performance, "now");
    clock.mockReturnValue(10_000);

    for (const fixture of [first, second]) {
      await expectSweep(fixture, 1);
    }
    for (let sweep = 0; sweep < 2; sweep++) {
      for (const fixture of [first, second]) {
        await expectSweep(fixture, 0);
        pressure.publish(false);
      }
    }
    expect(started()).toBe(1);

    const release = createDeferredCore();
    const holder = archiveWorkers.runExclusiveSqliteTranscriptArchiveWorker(() => release.promise);
    const queued = archiveWorkers.runExclusiveSqliteTranscriptArchiveWorker(async () => "next");
    try {
      pressure.publish(true);
    } finally {
      release.resolve();
    }
    await expect(Promise.all([holder, queued])).resolves.toEqual([undefined, "next"]);

    const runWorker = archiveWorkers.runSqliteTranscriptArchiveWorkerOperation;
    let admissionPulses = 0;
    vi.spyOn(archiveWorkers, "runSqliteTranscriptArchiveWorkerOperation").mockImplementation(
      (params) =>
        params.expectedMessageType === "reclaimed"
          ? runWorker({
              ...params,
              withWriteAdmission: (...args) => {
                admissionPulses++;
                pressure.publish(true);
                return params.withWriteAdmission(...args);
              },
            })
          : runWorker(params),
    );
    await restoreSessionColdTranscript(first.scope);
    expect(admissionPulses).toBeGreaterThan(0);
    expect(first.snapshot()).toEqual(first.original);
    expect(started()).toBe(1);
    expect(pressureRetirements()).toBe(retired);

    pressure.publish(true);
    await vi.waitFor(() => expect(pressureRetirements()).toBe(retired + 1));
    await restoreSessionColdTranscript(second.scope);
    expect(second.snapshot()).toEqual(second.original);
    expect(started()).toBe(2);
    clock.mockReturnValue(11_000);
    pressure.publish(false);
    await vi.waitFor(() => expect(pressureRetirements()).toBe(retired + 2));
  }));

it("leaves WAL truncation to maintenance and owner shutdown across a cold batch and restore", async () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const fixture = await createSessionColdStorageFixture(state.statePath("cold-close-wal.sqlite"));
    const expected = fixture.snapshot();
    const walBytes = async () => (await statIfExists(`${fixture.options.path}-wal`))?.size ?? 0;
    const input = { config: maintenanceConfig(fixture.options.path) };
    const writerScope = { ...fixture.scope, sessionId: currentId };
    const trace = createTrajectoryEvent({
      type: "concurrent-after-cold-batch",
      sessionId: currentId,
      seq: 0,
    });
    trace.sessionKey = writerScope.sessionKey;

    const write = sessionScope.runExclusiveSqliteSessionWrite;
    let concurrentWrite: Promise<void> | undefined;
    let walBytesAfterColdBatch = -1;
    vi.spyOn(sessionScope, "runExclusiveSqliteSessionWrite").mockImplementation(
      async (scope, run, operation, diagnostics, ...rest) => {
        if (diagnostics?.kind !== "cold-batch" || concurrentWrite) {
          return write(scope, run, operation, diagnostics, ...rest);
        }
        return write(
          scope,
          async () => {
            concurrentWrite = withOpenClawAgentDatabaseWrite(
              fixture.options,
              () => {
                appendSqliteTrajectoryRuntimeEvents(writerScope, [trace]);
              },
              fixture.database(),
            );
            const result = await run();
            walBytesAfterColdBatch = await walBytes();
            return result;
          },
          operation,
          diagnostics,
          ...rest,
        );
      },
    );

    const archived = await runSessionColdStorageMaintenance(input);
    await concurrentWrite;
    expect(archived.archivedTranscripts).toBe(1);
    expect(walBytesAfterColdBatch).toBeGreaterThan(0);
    expect((await loadSqliteTrajectoryRuntimeEvents(writerScope)).map((row) => row.type)).toEqual([
      "concurrent-after-cold-batch",
    ]);

    // Subsequent automatic cold maintenance shrinks the WAL to 0 without any manual checkpoint.
    const maintained = await runSessionColdStorageMaintenance(input);
    expect(maintained.archivedTranscripts).toBe(0);
    expect(await walBytes()).toBe(0);

    await restoreSessionColdTranscript(fixture.scope);
    expect(await walBytes()).toBeGreaterThan(0);
    expect(fixture.snapshot()).toEqual(expected);

    expect(await closeOpenClawAgentDatabaseByPathAsync(fixture.options.path)).toBe(true);
    expect(await walBytes()).toBe(0);
    expect(fixture.snapshot()).toEqual(expected);
  }));
