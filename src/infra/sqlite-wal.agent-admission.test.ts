import { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeOpenClawAgentDatabaseByPath,
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import {
  runOpenClawAgentWorkerWrite,
  runOpenClawAgentWriteAdmission,
} from "../state/openclaw-agent-write-admission.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { onSqliteWalCheckpoint } from "./sqlite-wal-checkpoint.js";
import { observeSqliteWalPeriodicWork } from "./sqlite-wal-scheduler.test-support.js";
import * as walAdmission from "./sqlite-wal-write-admission.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  vi.restoreAllMocks();
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawStateDatabaseForTest();
});

it("maintains missing and growth-stale agent statistics only on periodic worker passes", async () => {
  const root = tempDirs.make("openclaw-agent-planner-");
  await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
    openOpenClawStateDatabase();
    const scheduled = observeSqliteWalPeriodicWork();
    const register = walAdmission.registerSqliteWalWorkerMaintenance;
    let deferNext = false;
    let deferred = false;
    const registration = vi
      .spyOn(walAdmission, "registerSqliteWalWorkerMaintenance")
      .mockImplementation((database, execute, cancel) =>
        register(
          database,
          async (request) => {
            if (deferNext) {
              deferNext = false;
              deferred = true;
              return { reclaimedPages: 0, deferred: true };
            }
            const result = await execute(request);
            deferred = result?.deferred === true;
            return result;
          },
          cancel,
        ),
      );
    let database: ReturnType<typeof openOpenClawAgentDatabase>;
    try {
      database = openOpenClawAgentDatabase({ agentId: "main" });
    } finally {
      registration.mockRestore();
      scheduled.restore();
    }
    const maintain = async () => {
      // Slow checkpoints defer planner work to a later periodic pass.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        deferred = false;
        await scheduled.periodic();
        if (!deferred) {
          return;
        }
      }
      throw new Error("SQLite statistics maintenance deferred for five periodic passes");
    };
    const db = database.db;
    const stats = () =>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_stat1'").get()
        ? db
            .prepare("SELECT stat FROM sqlite_stat1 WHERE idx='sqlite_autoindex_cache_entries_1'")
            .get()?.stat
        : undefined;
    const grow = (start: number, end: number) =>
      db.exec(`
      WITH RECURSIVE rows(n) AS (VALUES(${start}) UNION ALL SELECT n+1 FROM rows WHERE n<${end})
      INSERT INTO cache_entries(scope,key,value_json,updated_at)
      SELECT 'planner',printf('%08d',n),'{}',1 FROM rows;
    `);
    grow(1, 32);
    expect(stats()).toBeUndefined();
    const exec = vi.spyOn(db, "exec");
    try {
      await maintain();
      const small = stats();
      expect(small).toBe("32 32 1");
      grow(33, 8192);
      expect(stats()).toBe(small);
      deferNext = true;
      await maintain();
      expect(Number(String(stats()).split(" ")[0])).toBeGreaterThan(1000);
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM cache_entries WHERE scope='planner'").get(),
      ).toEqual({ n: 8192 });
      expect(exec.mock.calls.filter(([sql]) => /ANALYZE|optimize/i.test(sql))).toEqual([]);
    } finally {
      exec.mockRestore();
    }
  });
});

it.each([
  { retirement: "keep", defer: false },
  { retirement: "keep", defer: true },
  { retirement: "close", defer: false },
  { retirement: "replace", defer: false },
] as const)(
  "admits one bounded periodic pass on the published agent handle ($retirement, deferred: $defer)",
  async ({ retirement, defer }) => {
    const root = tempDirs.make("openclaw-agent-wal-admission-");
    await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
      openOpenClawStateDatabase();
      const scheduled = observeSqliteWalPeriodicWork();
      const queued = createDeferredCore();
      let completedRequests = 0;
      let reclamationChunks = 0;
      let needsContinuation = false;
      let stoppedEarly = false;
      const register = walAdmission.registerSqliteWalWorkerMaintenance;
      const registration = vi
        .spyOn(walAdmission, "registerSqliteWalWorkerMaintenance")
        .mockImplementation((database, execute, cancel) =>
          register(
            database,
            async (request) => {
              const work = execute(request);
              queued.resolve();
              const result = await work;
              completedRequests += 1;
              // Add an early yield without clearing a real worker's backoff signal.
              const reported =
                defer && result && result.reclaimedPages > 0
                  ? { ...result, deferred: true }
                  : result;
              stoppedEarly =
                reported === undefined ||
                reported.deferred === true ||
                reported.reclaimedPages <= 0;
              if (reported && reported.reclaimedPages > 0) {
                reclamationChunks += 1;
              }
              needsContinuation =
                reported !== undefined &&
                !reported.deferred &&
                reported.reclaimedPages > 0 &&
                reported.reclaimedPages < request.maxPages;
              return reported;
            },
            cancel,
          ),
        );
      let database: ReturnType<typeof openOpenClawAgentDatabase>;
      try {
        database = openOpenClawAgentDatabase({ agentId: "main" });
      } finally {
        registration.mockRestore();
        scheduled.restore();
      }
      const periodic = scheduled.periodic;
      database.db.exec("ANALYZE");
      database.db
        .prepare(
          "INSERT INTO cache_entries(scope, key, value_json, blob, updated_at) VALUES ('wal-proof', 'pages', '{}', randomblob(4194304), 1)",
        )
        .run();
      database.db.prepare("DELETE FROM cache_entries WHERE scope = 'wal-proof'").run();
      const freePages = () =>
        Number(database.db.prepare("PRAGMA freelist_count").get()?.freelist_count);
      const before = freePages();
      expect(before).toBeGreaterThan(512);
      let foreground: Promise<void> | undefined;
      let foregroundFreePages = 0;
      const exec = vi.spyOn(database.db, "exec");
      const prepare = vi.spyOn(database.db, "prepare");
      const vacuumCalls = () =>
        exec.mock.calls.filter(([sql]) => sql.startsWith("PRAGMA incremental_vacuum("));
      const checkpointCalls = () =>
        prepare.mock.calls.filter(([sql]) => sql.startsWith("PRAGMA wal_checkpoint("));
      const options = { agentId: "main", path: database.path };
      const unobserve = onSqliteWalCheckpoint((observation) => {
        if (observation.databasePath !== database.path || retirement !== "keep") {
          return;
        }
        if (observation.health.state === "error") {
          return;
        }
        const remaining = freePages();
        if (remaining < before && !foreground) {
          foreground = runOpenClawAgentWriteAdmission(options, () => {
            foregroundFreePages = freePages();
          });
        }
      });
      try {
        const entered = createDeferredCore();
        const release = createDeferredCore();
        const reservation = runOpenClawAgentWorkerWrite(options, async () => {
          entered.resolve();
          await release.promise;
        });
        await entered.promise;
        let initialPeriodicWork: Promise<unknown> | undefined;
        try {
          initialPeriodicWork = Promise.resolve(periodic());
          await queued.promise;
          expect(vacuumCalls()).toHaveLength(0);
          expect(checkpointCalls()).toHaveLength(0);
          expect(freePages()).toBe(before);
          if (retirement !== "keep") {
            expect(closeOpenClawAgentDatabaseByPath(database.path)).toBe(true);
            if (retirement === "replace") {
              const replacement = openOpenClawAgentDatabase(options);
              expect(replacement.db.isOpen).toBe(true);
              expect(replacement.db === database.db).toBe(false);
            }
          }
        } finally {
          release.resolve();
          try {
            await reservation;
            // Settlement can precede the page limit when maintenance defers.
            await initialPeriodicWork;
            await runOpenClawAgentWriteAdmission(options, () => undefined);
            await foreground;
          } finally {
            await initialPeriodicWork;
          }
        }
        if (retirement === "keep") {
          expect(vacuumCalls()).toEqual([]);
          expect(checkpointCalls()).toEqual([]);
          expect(database.walMaintenance.health).toMatchObject({
            state: "complete",
            warning: false,
          });
          expect(completedRequests).toBeGreaterThan(0);
          expect(needsContinuation).toBe(false);
          if (defer) {
            expect(completedRequests).toBe(1);
          }
          const reclaimed = before - freePages();
          expect(reclaimed).toBeGreaterThan(0);
          expect(reclaimed).toBeLessThanOrEqual(512);
          if (!stoppedEarly) {
            expect(reclaimed).toBe(512);
          }
          if (defer) {
            expect(reclaimed).toBeLessThan(512);
          }
          expect(foreground).toBeDefined();
          expect(foregroundFreePages).toBeGreaterThan(before - 512);
          expect(foregroundFreePages).toBeLessThan(before);
          if (reclamationChunks > 1) {
            expect(foregroundFreePages).toBeGreaterThan(freePages());
          }
          const reader = openNodeSqliteDatabase(database.path, { readOnly: true });
          try {
            reader.exec("BEGIN");
            reader.prepare("SELECT COUNT(*) FROM cache_entries").get();
            database.db
              .prepare(
                "INSERT INTO cache_entries(scope,key,blob,updated_at) VALUES('wal-proof','held',zeroblob(4096),1)",
              )
              .run();
            const heldFreePages = freePages();
            for (const expectedState of ["blocked", "blocked", "complete"] as const) {
              if (expectedState === "complete") {
                reader.exec("ROLLBACK");
              }
              let observed = false;
              const stop = onSqliteWalCheckpoint((event) => {
                if (event.databasePath === database.path) {
                  observed = true;
                }
              });
              let periodicWork: Promise<unknown> | undefined;
              try {
                periodicWork = Promise.resolve(periodic());
                await periodicWork;
                expect(observed).toBe(true);
                expect(database.walMaintenance.health?.state).toBe(expectedState);
                if (expectedState === "blocked") {
                  expect(freePages()).toBe(heldFreePages);
                }
              } finally {
                stop();
                await periodicWork;
              }
              await runOpenClawAgentWriteAdmission(options, () => undefined);
            }
            expect(checkpointCalls()).toEqual([]);
            expect(vacuumCalls()).toEqual([]);
          } finally {
            reader.close();
          }
        } else {
          expect(vacuumCalls()).toEqual([]);
        }
      } finally {
        unobserve();
      }
    });
  },
);

const workerSource = String.raw`
  const { parentPort, workerData } = require("node:worker_threads");
  const messages = [];
  let receiver;
  parentPort.on("message", (message) => {
    if (receiver) {
      const resolve = receiver;
      receiver = undefined;
      resolve(message);
    } else messages.push(message);
  });
  const receive = () => messages.length
    ? Promise.resolve(messages.shift())
    : new Promise((resolve) => { receiver = resolve; });
  (async () => {
    const { register } = await import(workerData.loader);
    register();
    const agent = await import(workerData.agentModule);
    const state = await import(workerData.stateModule);
    state.openOpenClawStateDatabase();
    const { observeSqliteWalPeriodicWork } = await import(workerData.walTestModule);
    const scheduled = observeSqliteWalPeriodicWork();
    let phase = "opening";
    let admitted = false;
    let authorized = true;
    const withAdmission = async (run) => {
      parentPort.postMessage({ type: "request", phase });
      const permit = await receive();
      if (permit.type !== "permit") throw new Error("Expected parent write admission");
      admitted = true;
      authorized = true;
      try {
        return await run(() => {
          if (!authorized) throw new Error("Worker operation authority revoked");
        });
      }
      finally {
        admitted = false;
        if (phase !== "close") parentPort.postMessage({ type: "release" });
      }
    };
    let database;
    await agent.withOpenClawAgentDatabaseAdmission(workerData.options, withAdmission, (opened) => {
      database = opened;
    });
    scheduled.restore();
    const periodic = scheduled.periodic;
    const periodicWork = [];
    const fs = require("node:fs");
    const readdir = fs.promises.readdir.bind(fs.promises);
    // Sidecar identity has separate coverage; drain this scan to the real deferred admission.
    fs.promises.readdir = (pathname, ...args) => pathname === "/proc/self/fd"
      ? Promise.resolve([]) : readdir(pathname, ...args);
    const nativeExec = database.db.exec.bind(database.db);
    const admission = globalThis[Symbol.for("openclaw.sqliteWalWriteAdmissions")].get(database.db);
    const admit = admission.admit;
    const queued = new Promise((resolve) => {
      admission.admit = (operation) => {
        const pending = admit(operation);
        resolve();
        return pending;
      };
    });
    const withinAdmission = [];
    database.db.exec = (sql) => {
      if (sql.startsWith("PRAGMA incremental_vacuum(")) withinAdmission.push(admitted);
      return nativeExec(sql);
    };
    parentPort.postMessage({ type: "ready" });
    const command = await receive();
    if (command.type !== "tick") throw new Error("Expected timer command");
    if (!workerData.revoke) {
      periodicWork.push(periodic(), periodic(), periodic());
      await queued;
    }
    parentPort.postMessage({ type: "ticked", count: withinAdmission.length });
    if (!workerData.retire) {
      phase = "flush";
      await agent.withOpenClawAgentDatabaseAdmission(workerData.options, withAdmission, async () => {
        if (workerData.revoke) {
          periodicWork.push(periodic());
          await queued;
          authorized = false;
        }
      });
    }
    phase = "close";
    await withAdmission(async () => {
      const cleanup = await agent.settleOpenClawAgentDatabaseWorkerClose(database.path);
      if (!cleanup.settled) throw new Error("Worker database cleanup did not settle");
      state.closeOpenClawStateDatabaseForTest();
    });
    await Promise.all(periodicWork);
    parentPort.postMessage({ type: "result", withinAdmission });
    parentPort.close();
  })().catch((error) => {
    parentPort.postMessage({ type: "failure", message: error.message });
    process.exitCode = 1;
    parentPort.close();
  });
`;

it.each([
  { retire: false, revoke: false },
  { retire: true, revoke: false },
  { retire: false, revoke: true },
])(
  "keeps retained Worker timer writes inside parent admission (retire: $retire, revoke: $revoke)",
  async ({ retire, revoke }) => {
    const root = tempDirs.make("openclaw-worker-wal-admission-");
    await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
      const initialized = openOpenClawAgentDatabase({ agentId: "main" });
      initialized.db.exec(`INSERT INTO cache_entries(scope, key, blob, updated_at)
        VALUES ('wal-proof', 'pages', zeroblob(4194304), 1);
        DELETE FROM cache_entries WHERE scope = 'wal-proof';`);
      const options = {
        agentId: "main",
        path: initialized.path,
        env: { OPENCLAW_STATE_DIR: root },
      };
      closeOpenClawAgentDatabaseByPath(initialized.path);
      const worker = new Worker(workerSource, {
        eval: true,
        execArgv: [],
        workerData: {
          options,
          retire,
          revoke,
          loader: import.meta.resolve("tsx/esm/api"),
          agentModule: new URL("../state/openclaw-agent-db.ts", import.meta.url).href,
          stateModule: new URL("../state/openclaw-state-db.ts", import.meta.url).href,
          walTestModule: new URL("./sqlite-wal-scheduler.test-support.ts", import.meta.url).href,
        },
      });
      const ready = createDeferredCore();
      const ticked = createDeferredCore<number>();
      const requested = createDeferredCore();
      const result = createDeferredCore<boolean[]>();
      const admissions: Promise<void>[] = [];
      const exited = new Promise<number>((resolve) => {
        worker.once("exit", resolve);
      });
      const fail = (error: Error) => {
        ready.reject(error);
        ticked.reject(error);
        requested.reject(error);
        result.reject(error);
      };
      for (const deferred of [ready, ticked, requested, result]) {
        void deferred.promise.catch(() => {});
      }
      worker.once("error", fail);
      let releaseAdmission: (() => void) | undefined;
      worker.on("message", (message) => {
        if (message.type === "request") {
          const released = createDeferredCore();
          const admission = runOpenClawAgentWorkerWrite(options, async () => {
            if (worker.threadId === -1) {
              return;
            }
            releaseAdmission = released.resolve;
            worker.postMessage({ type: "permit" }, []);
            await (message.phase === "close" ? exited : Promise.race([released.promise, exited]));
          });
          admissions.push(admission);
          void admission.catch(fail);
          if (message.phase !== "opening") {
            requested.resolve();
          }
        } else if (message.type === "release") {
          releaseAdmission?.();
        } else if (message.type === "ready") {
          ready.resolve();
        } else if (message.type === "ticked") {
          ticked.resolve(message.count);
        } else if (message.type === "result") {
          result.resolve(message.withinAdmission);
        } else if (message.type === "failure") {
          fail(new Error(message.message));
        }
      });
      const release = createDeferredCore();
      let holding: Promise<void> | undefined;
      try {
        await ready.promise;
        const entered = createDeferredCore();
        holding = runOpenClawAgentWorkerWrite(options, async () => {
          entered.resolve();
          await release.promise;
        });
        await entered.promise;
        worker.postMessage({ type: "tick" }, []);
        expect(await ticked.promise).toBe(0);
        await requested.promise;
        release.resolve();
        await holding;
        expect(await result.promise).toEqual(retire || revoke ? [] : [true]);
        expect(await exited).toBe(0);
      } finally {
        release.resolve();
        await holding;
        await worker.terminate();
        await Promise.allSettled([exited, ...admissions]);
      }
    });
  },
);
