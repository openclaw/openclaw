import { setImmediate } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import {
  sqliteMaintenanceFixture,
  sqliteSchedulerClock,
} from "./sqlite-maintenance-fixture.test-support.js";
import {
  cancelSqliteWalWriteAdmission,
  registerDeferredSqliteWalWriteAdmission,
  registerSqliteWalWorkerMaintenance,
} from "./sqlite-wal-write-admission.js";
import { configureSqlitePreSchemaPragmas } from "./sqlite-wal.js";

const resources = sqliteMaintenanceFixture();

function createDatabase() {
  const dbPath = resources.file();
  const db = resources.open(dbPath);
  const pragma = (name: string) => Number(db.prepare(`PRAGMA ${name};`).get()?.[name]);
  return { db, dbPath, pragma };
}

describe("sqlite WAL checkpoint tick", () => {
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

  it("waits for a large log flush before checkpointing and before stopping", async () => {
    const clock = sqliteSchedulerClock();
    const { db, dbPath } = createDatabase();
    const gate = createEnteredGate();
    resources.retain(gate.release);
    let admit = async () => false;
    const maintenance = resources.maintain(db, {
      checkpointIntervalMs: 60_000,
      databasePath: dbPath,
      flushLargeWal: (admission) => {
        admit = admission;
        return gate.wait();
      },
    });
    db.exec("CREATE TABLE payload (value BLOB NOT NULL);");

    const tick = clock.advanceBy(10_000);
    await gate.entered;
    expect(maintenance.health).toBeUndefined();
    expect(await admit()).toBe(true);
    const stopped = vi.fn();
    const stopping = maintenance.stop().then(stopped);
    expect(await admit()).toBe(false);
    await setImmediate();
    expect(stopped).not.toHaveBeenCalled();

    gate.release();
    await Promise.all([tick, stopping]);
    expect(maintenance.health).toBeUndefined();
  });

  it.each(["grant", "stop"])(
    "holds a deferred worker's log copy until its next %s",
    async (end) => {
      const clock = sqliteSchedulerClock();
      const { db, dbPath } = createDatabase();
      const admitted: boolean[] = [];
      const maintenance = resources.maintain(db, {
        checkpointIntervalMs: 60_000,
        databasePath: dbPath,
        flushLargeWal: async (admit) => {
          admitted.push(await admit());
        },
      });
      const flush = registerDeferredSqliteWalWriteAdmission(db);
      db.exec("CREATE TABLE payload (value BLOB NOT NULL);");

      const tick = clock.advanceBy(10_000);
      await setImmediate();
      expect(admitted).toEqual([]);
      if (end === "stop") {
        await Promise.all([tick, maintenance.stop()]);
        expect(admitted).toEqual([false]);
        return;
      }
      const assertCurrent = vi.fn();
      flush(assertCurrent);
      await setImmediate();
      expect(assertCurrent).toHaveBeenCalledOnce();
      expect(admitted).toEqual([true]);
      expect(maintenance.health).toBeUndefined();
      flush(assertCurrent);
      await tick;
      expect(maintenance.health).toBeDefined();
    },
  );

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
