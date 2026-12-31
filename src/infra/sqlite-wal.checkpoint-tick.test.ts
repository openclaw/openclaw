import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { createEnteredGate, createTestCheckpoint } from "../agents/entered-gate.test-support.js";
import { createDeferredCore } from "../shared/deferred.js";
import * as sqliteLibrary from "./bun-sqlite-library.js";
import {
  sqliteMaintenanceFixture,
  sqliteSchedulerClock,
} from "./sqlite-maintenance-fixture.test-support.js";
import * as walTick from "./sqlite-wal-tick.js";
import {
  cancelSqliteWalWriteAdmission,
  registerDeferredSqliteWalWriteAdmission,
  registerSqliteWalWorkerMaintenance,
} from "./sqlite-wal-write-admission.js";
import {
  configureSqliteConnectionPragmas,
  configureSqlitePreSchemaPragmas,
  configureStateSqliteConnectionPragmas,
  EMERGENCY_SQLITE_WAL_BYTES,
} from "./sqlite-wal.js";
import { readDatabasePathIdentitySync } from "./sqlite-worker-identity.js";

const resources = sqliteMaintenanceFixture();

function createDatabase() {
  const dbPath = resources.file();
  const db = resources.open(dbPath);
  const pragma = (name: string) => Number(db.prepare(`PRAGMA ${name};`).get()?.[name]);
  return { db, dbPath, pragma };
}

function startWorkerTick(isScheduledMaintenanceSuspended?: () => boolean) {
  const clock = sqliteSchedulerClock();
  const { db, dbPath } = createDatabase();
  const maintenance = configureStateSqliteConnectionPragmas(
    db,
    {
      databasePath: dbPath,
      isScheduledMaintenanceSuspended,
    },
    readDatabasePathIdentitySync(dbPath),
  );
  resources.retain(maintenance.stop);
  clock.restore();
  const { counts } = resources.count(db, "inline", /wal_checkpoint/iu);
  db.exec("CREATE TABLE events(value TEXT); INSERT INTO events VALUES ('one')");
  return { maintenance, counts, tick: Promise.resolve(clock.advanceBy(10_000)) };
}

describe("sqlite WAL checkpoint tick", () => {
  it.each(["close", "suspend"])(
    "skips a queued checkpoint on %s and joins the active worker exit",
    async (action) => {
      vi.spyOn(sqliteLibrary, "captureSqliteWorkerClosePolicy").mockReturnValue(false);
      const exit = createEnteredGate();
      const terminate = vi.spyOn(Worker.prototype, "terminate");
      terminate.mockImplementationOnce(async function (this: Worker) {
        await exit.wait();
        terminate.mockRestore();
        return this.terminate();
      });
      const { maintenance, counts, tick } = startWorkerTick();
      const stopped = vi.fn();
      let stopping: Promise<void>;
      let second: ReturnType<typeof startWorkerTick>;
      let suspended = false;
      try {
        await exit.waitForEntry(tick, "The checkpoint completed before worker exit");
        const queued = createTestCheckpoint();
        const run = walTick.runWalTick;
        vi.spyOn(walTick, "runWalTick").mockImplementationOnce((...args) => {
          const result = run(...args);
          queued.resolve();
          return result;
        });
        second = startWorkerTick(() => suspended);
        await queued.waitBefore(second.tick, "The second tick never queued");
        if (action === "close") {
          const retired = vi.fn();
          const retiring = second.maintenance.stop().then(retired);
          await nextTurn();
          expect(retired).toHaveBeenCalledOnce();
          await retiring;
        } else {
          suspended = true;
        }
        stopping = maintenance.stop().then(stopped);
        await nextTurn();
        expect(stopped).not.toHaveBeenCalled();
        expect(maintenance.health).toBeUndefined();
      } finally {
        exit.release();
      }
      await Promise.all([tick, stopping, second.tick]);
      expect(second.maintenance.health).toBeUndefined();
      expect(second.counts.inline).toBe(0);
      expect(stopped).toHaveBeenCalledOnce();
      expect(maintenance.health?.state).toBe("complete");
      expect(maintenance.health?.checkpointedFrames).toBeGreaterThan(0);
      expect(maintenance.health?.walBytes).toBeLessThan(4 * 1024 * 1024);
      expect(counts.inline).toBe(0);
    },
  );

  it("keeps a deferred agent write moving while a scheduled PASSIVE copy is outstanding", async () => {
    const clock = sqliteSchedulerClock();
    const databasePath = resources.file();
    const db = resources.open(databasePath, {}, true);
    const maintenance = configureStateSqliteConnectionPragmas(db, {
      databasePath,
      autoCheckpointPages: 0,
    });
    resources.retain(maintenance.stop);
    const flush = registerDeferredSqliteWalWriteAdmission(db, () =>
      readDatabasePathIdentitySync(databasePath),
    );
    const assertCurrent = vi.fn();
    const { counts } = resources.count(db, "inline", /wal_checkpoint/iu);
    const copy = createEnteredGate();
    const run = walTick.runWalTick;
    const worker = vi.spyOn(walTick, "runWalTick").mockImplementationOnce(async (...args) => {
      await copy.wait();
      return run(...args);
    });
    db.exec("CREATE TABLE events(value TEXT); INSERT INTO events VALUES ('one')");
    const tick = Promise.resolve(clock.advanceBy(10_000));
    try {
      expect(worker).not.toHaveBeenCalled();
      const scan = process.platform === "linux" ? vi.spyOn(fs, "readdirSync") : undefined;
      flush(assertCurrent);
      expect(assertCurrent).toHaveBeenCalledOnce();
      if (scan) {
        expect(scan).toHaveBeenCalledWith("/proc/self/fd");
        expect(assertCurrent).toHaveBeenCalledBefore(scan);
        scan.mockRestore();
      }
      expect(counts.inline).toBe(0);
      await copy.waitForEntry(tick, "The worker never received the deferred checkpoint");
      db.exec("INSERT INTO events VALUES ('two')");
      flush(assertCurrent);
      expect(db.prepare("SELECT value FROM events ORDER BY rowid").all()).toEqual([
        { value: "one" },
        { value: "two" },
      ]);
    } finally {
      copy.release();
    }
    await tick;
    expect(worker).toHaveBeenCalledOnce();
    expect(counts.inline).toBe(0);
    expect(maintenance.health?.state).toBe("complete");
    expect(maintenance.health?.checkpointedFrames).toBeGreaterThan(0);
  });

  it.runIf(process.platform === "linux").each(["dispatch", "recycle", "superseded"])(
    "keeps the full pass eligible after a blocked sidecar check (%s)",
    async (phase) => {
      const clock = sqliteSchedulerClock();
      const databasePath = resources.file();
      const db = resources.open(databasePath, {}, true);
      const maintenance = configureStateSqliteConnectionPragmas(db, {
        databasePath,
        checkpointIntervalMs: 11_000,
        checkpointMode: "PASSIVE",
      });
      resources.retain(maintenance.stop);
      const flush = registerDeferredSqliteWalWriteAdmission(db, () =>
        readDatabasePathIdentitySync(databasePath),
      );
      db.exec("CREATE TABLE events(value TEXT)");
      const tick = Promise.resolve(clock.advanceBy(10_000));
      const counter = trackSqliteStatementExecutions(db, ["passive", "recycle"], (sql) => {
        if (/wal_checkpoint.*PASSIVE/iu.test(sql)) {
          return "passive";
        }
        return /wal_checkpoint.*TRUNCATE/iu.test(sql) ? "recycle" : null;
      });
      resources.retain(counter.restore);
      const { counts } = counter;
      const admitted = vi.fn();
      const started = createTestCheckpoint();
      const run = walTick.runWalTick;
      const worker = vi.spyOn(walTick, "runWalTick").mockImplementationOnce(async (...args) => {
        const result = expectDefined(await run(...args), "worker checkpoint");
        result.checkpoint.health.walBytes = EMERGENCY_SQLITE_WAL_BYTES;
        started.resolve();
        return result;
      });
      if (phase !== "dispatch") {
        flush(admitted);
        await started.waitBefore(tick, "The permitted checkpoint was not dispatched");
        await nextTurn();
      }
      const previous = phase === "dispatch" ? 0 : 1;
      const inspection = createDeferredCore<string[]>();
      const directoryFs: { readdir(pathname: fs.PathLike): Promise<string[]> } = fs.promises;
      const read = vi.spyOn(directoryFs, "readdir").mockReturnValueOnce(inspection.promise);
      const full = clock.advanceBy(1_000);
      try {
        expect(read).toHaveBeenCalledWith("/proc/self/fd");
        const check = vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => {
          throw Object.assign(new Error("descriptor lookup failed"), { code: "EMFILE" });
        });
        flush(admitted);
        expect(admitted).toHaveBeenCalledTimes(previous + 1);
        expect(check).toHaveBeenCalledWith("/proc/self/fd");
        expect(worker).toHaveBeenCalledTimes(previous);
        expect(counts.recycle).toBe(0);
      } finally {
        inspection.resolve([]);
        await full;
      }
      await nextTurn();
      if (phase === "superseded") {
        expect(maintenance.checkpoint()).toBe(true);
      } else if (phase === "recycle") {
        // The full pass must still detect a WAL that needs recycling.
        const stat = fs.statSync.bind(fs);
        vi.spyOn(fs, "statSync").mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
          if (!rest.length && String(path) === `${databasePath}-wal`) {
            return { size: EMERGENCY_SQLITE_WAL_BYTES } as fs.Stats;
          }
          return (stat as (...args: unknown[]) => fs.Stats)(path, ...rest);
        }) as typeof fs.statSync);
      }
      const previousChecks = counts.passive;
      flush(admitted);
      expect(admitted).toHaveBeenCalledTimes(previous + 2);
      if (phase === "dispatch") {
        await started.waitBefore(tick, "The permitted checkpoint was not dispatched");
      } else {
        // One lease must be enough to run the queued full pass, even if
        // another checkpoint superseded the original copy during the scan.
        expect(counts.passive).toBe(previousChecks + 1);
        expect(counts.recycle).toBe(phase === "recycle" ? 1 : 0);
      }
      expect(worker).toHaveBeenCalledOnce();
      await maintenance.stop();
      await tick;
    },
  );

  it.each([
    { deferred: false, save: false, close: false, copy: "fast" },
    { deferred: false, save: true, close: false, copy: "fast" },
    { deferred: true, save: false, close: false, copy: "fast" },
    { deferred: true, save: true, close: false, copy: "fast" },
    { deferred: true, save: false, close: true, copy: "fast" },
    { deferred: true, save: false, close: false, copy: "slow" },
    { deferred: true, save: false, close: false, copy: "emergency" },
  ])(
    "recycles only a current PASSIVE copy on the writer (deferred: $deferred, save: $save, close: $close, copy: $copy)",
    async ({ deferred, save, close, copy }) => {
      const deferRecycle = copy === "slow";
      const clock = sqliteSchedulerClock();
      if (copy === "emergency") {
        vi.spyOn(performance, "now").mockImplementation(() => clock.clock.monotonicNow());
      }
      const databasePath = resources.file();
      const db = resources.open(databasePath, {}, true);
      const maintenance = configureStateSqliteConnectionPragmas(
        db,
        {
          databasePath,
          busyTimeoutMs: 5_000,
        },
        deferred ? undefined : readDatabasePathIdentitySync(databasePath),
      );
      resources.retain(maintenance.stop);
      const flush = deferred
        ? registerDeferredSqliteWalWriteAdmission(db, () =>
            readDatabasePathIdentitySync(databasePath),
          )
        : undefined;
      const copied = createTestCheckpoint();
      db.exec("CREATE TABLE events(value TEXT); INSERT INTO events VALUES ('one')");
      const run = walTick.runWalTick;
      vi.spyOn(walTick, "runWalTick").mockImplementationOnce(async (...args) => {
        const result = expectDefined(await run(...args), "worker checkpoint");
        result.checkpoint.health.walBytes = deferRecycle
          ? 96 * 1024 * 1024
          : EMERGENCY_SQLITE_WAL_BYTES;
        if (copy !== "fast") {
          result.elapsedMs = 3_000;
        }
        copied.resolve();
        if (!flush && save) {
          db.exec("INSERT INTO events VALUES ('two')");
        }
        return result;
      });
      const { counts } = resources.count(db, "recycle", /wal_checkpoint.*TRUNCATE/iu);
      const tick = Promise.resolve(clock.advanceBy(10_000));
      if (flush) {
        const assertCurrent = vi.fn();
        flush(assertCurrent);
        await copied.waitBefore(tick, "The deferred copy did not run");
        await nextTurn();
        expect(counts.recycle).toBe(0);
        if (copy === "emergency") {
          // Let the PASSIVE backoff expire before another writer lease arrives.
          await clock.advanceBy(65_000);
        }
        if (deferRecycle) {
          expect(maintenance.health?.state).toBe("complete");
          await tick;
          expect(clock.wakes.at(-1)?.delayMs).toBeGreaterThan(10_000);
        }
        if (save) {
          db.exec("INSERT INTO events VALUES ('two')");
        }
        if (close) {
          await maintenance.stop();
        }
        flush(assertCurrent);
        expect(assertCurrent).toHaveBeenCalledTimes(close || deferRecycle ? 1 : 2);
      }
      await tick;
      expect(counts.recycle).toBe(save || close || deferRecycle ? 0 : 1);
      if (!close) {
        expect(maintenance.health?.state).toBe("complete");
      }
      if (copy === "emergency") {
        db.exec("INSERT INTO events VALUES ('two')");
        expect(clock.wakes.at(-1)?.delayMs).toBe(10_000);
      }
      expect(db.prepare("PRAGMA busy_timeout").get()?.timeout).toBe(5_000);
      expect(db.prepare("SELECT value FROM events ORDER BY rowid").all()).toEqual(
        save || copy === "emergency" ? [{ value: "one" }, { value: "two" }] : [{ value: "one" }],
      );
    },
  );

  it("keeps generic plugin ticks under their maintenance wrapper even with extra options", async () => {
    const clock = sqliteSchedulerClock();
    const { db, dbPath } = createDatabase();
    const runMaintenance = vi.fn(() => false);
    const options = {
      databasePath: dbPath,
      runMaintenance,
      checkpointWorker: readDatabasePathIdentitySync(dbPath),
    };
    const dispatch = vi.spyOn(walTick, "runWalTick");
    const maintenance = configureSqliteConnectionPragmas(db, options);
    resources.retain(maintenance.stop);
    db.exec("CREATE TABLE events(value TEXT)");
    await clock.advanceBy(10_000);
    expect(dispatch).not.toHaveBeenCalled();
    expect(runMaintenance).toHaveBeenCalledOnce();
    expect(maintenance.health).toBeUndefined();
  });

  it.each(["before", "after"])(
    "cancels delegated checkpoint wakeups when registered %s configuration",
    async (registrationOrder) => {
      const clock = sqliteSchedulerClock();
      const { db, dbPath, pragma } = createDatabase();
      let cancelled = 0;
      const requests: number[] = [];
      const registerWorker = () =>
        registerSqliteWalWorkerMaintenance(
          db,
          async (request) => {
            requests.push(request.maxPages);
            return undefined;
          },
          () => {
            cancelled += 1;
          },
        );
      if (registrationOrder === "before") {
        registerWorker();
      }
      const maintenance = resources.maintain(db, {
        checkpointIntervalMs: 60_000,
        databasePath: dbPath,
      });
      if (registrationOrder === "after") {
        expect(pragma("wal_autocheckpoint")).toBe(16 * 1024);
        expect(clock.armedAtMs).toBe(11_000);
        registerWorker();
      }
      expect(pragma("wal_autocheckpoint")).toBe(0);
      expect(clock.armedAtMs).toBe(61_000);

      await clock.advanceBy(50_000);
      expect(requests).toEqual([]);
      expect(clock.armedAtMs).toBe(61_000);
      await clock.advanceBy(10_000);
      expect(requests).toEqual([512]);
      expect(clock.armedAtMs).toBe(121_000);

      const prepare = vi.spyOn(db, "prepare");
      const exec = vi.spyOn(db, "exec");
      await cancelSqliteWalWriteAdmission(db);
      expect(cancelled).toBe(1);
      await maintenance.stop();
      expect(maintenance.close()).toBe(false);
      expect(prepare).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
      prepare.mockRestore();
      exec.mockRestore();
      expect(pragma("wal_autocheckpoint")).toBe(0);
      expect(clock.armedAtMs).toBeNull();
    },
  );

  it("joins admitted maintenance before native close and refuses subsequent wakes", async () => {
    vi.useFakeTimers();
    const { db } = createDatabase();
    const maintenance = resources.maintain(db, { checkpointIntervalMs: 100 });
    const gate = createEnteredGate();
    resources.retain(gate.release);
    const execute = vi.fn(async () => {
      await gate.wait();
      expect(db.isOpen).toBe(true);
      return undefined;
    });
    registerSqliteWalWorkerMaintenance(db, execute);
    vi.advanceTimersByTime(100);
    await gate.entered;
    const closed = vi.fn();
    const closing = maintenance.stop().then(() => {
      maintenance.close();
      db.close();
      closed();
    });
    await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    gate.release();
    await closing;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(closed).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
  });

  it("checkpoints on the maintenance tick and vacuums only on the periodic pass", async () => {
    const clock = sqliteSchedulerClock();
    const { db, dbPath, pragma } = createDatabase();
    const freelistCount = () => pragma("freelist_count");
    configureSqlitePreSchemaPragmas(db);
    const maintenance = resources.maintain(db, {
      busyTimeoutMs: 1_000,
      checkpointIntervalMs: 60_000,
      databasePath: dbPath,
    });
    db.exec(`CREATE TABLE payload (value BLOB NOT NULL);
      INSERT INTO payload VALUES (zeroblob(1048576));
      DELETE FROM payload;`);
    const freeBefore = freelistCount();
    expect(freeBefore).toBeGreaterThan(0);
    expect(maintenance.health).toBeUndefined();

    await clock.advanceBy(10_000);

    const ticked = expectDefined(maintenance.health, "WAL tick health");
    expect(ticked).toMatchObject({ state: "complete", checkpointedFrames: ticked.logFrames });
    expect(ticked.checkpointedFrames).toBeGreaterThan(0);
    expect(freelistCount()).toBe(freeBefore);

    for (let tick = 0; tick < 5; tick++) {
      await clock.advanceBy(10_000);
    }
    expect(freelistCount()).toBeLessThan(freeBefore);
  });
});
