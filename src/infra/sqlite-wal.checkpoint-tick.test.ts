import { setImmediate as nextTurn } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import * as sqliteLibrary from "./bun-sqlite-library.js";
import {
  sqliteMaintenanceFixture,
  sqliteSchedulerClock,
} from "./sqlite-maintenance-fixture.test-support.js";
import * as walTick from "./sqlite-wal-tick.js";
import {
  cancelSqliteWalWriteAdmission,
  registerSqliteWalWorkerMaintenance,
} from "./sqlite-wal-write-admission.js";
import { configureSqlitePreSchemaPragmas, EMERGENCY_SQLITE_WAL_BYTES } from "./sqlite-wal.js";
import { readDatabasePathIdentitySync } from "./sqlite-worker-identity.js";

const resources = sqliteMaintenanceFixture();

function createDatabase() {
  const dbPath = resources.file();
  const db = resources.open(dbPath);
  const pragma = (name: string) => Number(db.prepare(`PRAGMA ${name};`).get()?.[name]);
  return { db, dbPath, pragma };
}

describe("sqlite WAL checkpoint tick", () => {
  it("keeps small checkpoints off the writer and joins worker exit when native close is unqualified", async () => {
    vi.spyOn(sqliteLibrary, "captureSqliteWorkerClosePolicy").mockReturnValue(false);
    const exit = createEnteredGate();
    const terminate = vi.spyOn(Worker.prototype, "terminate");
    terminate.mockImplementationOnce(async function (this: Worker) {
      await exit.wait();
      terminate.mockRestore();
      return this.terminate();
    });
    const clock = sqliteSchedulerClock();
    const { db, dbPath } = createDatabase();
    const maintenance = resources.maintain(db, {
      databasePath: dbPath,
      checkpointWorker: readDatabasePathIdentitySync(dbPath),
    });
    const { counts } = resources.count(db, "inline", /wal_checkpoint/iu);
    db.exec("CREATE TABLE events(value TEXT); INSERT INTO events VALUES ('one')");
    const tick = Promise.resolve(clock.advanceBy(10_000));
    const stopped = vi.fn();
    let stopping: Promise<void>;
    try {
      await exit.waitForEntry(tick, "The checkpoint completed before worker exit");
      stopping = maintenance.stop().then(stopped);
      await nextTurn();
      expect(stopped).not.toHaveBeenCalled();
      expect(maintenance.health).toBeUndefined();
    } finally {
      exit.release();
    }
    await Promise.all([tick, stopping]);
    expect(stopped).toHaveBeenCalledOnce();
    expect(maintenance.health?.state).toBe("complete");
    expect(maintenance.health?.checkpointedFrames).toBeGreaterThan(0);
    expect(maintenance.health?.walBytes).toBeLessThan(4 * 1024 * 1024);
    expect(counts.inline).toBe(0);
  });

  it.each([false, true])(
    "recycles on the writer only if PASSIVE is current (new save: %s)",
    async (save) => {
      const clock = sqliteSchedulerClock();
      const databasePath = resources.file();
      const db = resources.open(databasePath, {}, true);
      const maintenance = resources.maintain(db, {
        databasePath,
        busyTimeoutMs: 5_000,
        checkpointWorker: readDatabasePathIdentitySync(databasePath),
      });
      db.exec("CREATE TABLE events(value TEXT); INSERT INTO events VALUES ('one')");
      const run = walTick.runWalTick;
      vi.spyOn(walTick, "runWalTick").mockImplementationOnce(async (input) => {
        const result = await run(input);
        result.checkpoint.health.walBytes = EMERGENCY_SQLITE_WAL_BYTES;
        if (save) {
          db.exec("INSERT INTO events VALUES ('two')");
        }
        return result;
      });
      const { counts } = resources.count(db, "recycle", /wal_checkpoint.*TRUNCATE/iu);
      await clock.advanceBy(10_000);
      expect(counts.recycle).toBe(save ? 0 : 1);
      expect(maintenance.health?.state).toBe("complete");
      expect(db.prepare("PRAGMA busy_timeout").get()?.timeout).toBe(5_000);
      expect(db.prepare("SELECT value FROM events ORDER BY rowid").all()).toEqual(
        save ? [{ value: "one" }, { value: "two" }] : [{ value: "one" }],
      );
    },
  );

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
