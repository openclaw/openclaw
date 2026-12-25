import { describe, expect, it, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import {
  sqliteMaintenanceFixture,
  sqliteSchedulerClock,
} from "./sqlite-maintenance-fixture.test-support.js";
import {
  createSqliteWalMaintenanceScheduler,
  registerDeferredSqliteWalWriteAdmission,
} from "./sqlite-wal-write-admission.js";
import { configureSqliteWalMaintenance } from "./sqlite-wal.js";

const resources = sqliteMaintenanceFixture();
const tick = { maxPages: 0, checkpointMode: "PASSIVE" as const };
const open = (filename: string, readOnly = false) => resources.open(filename, { readOnly }, true);
const maintain = resources.maintain;
const countCheckpoints = (db: ReturnType<typeof open>) =>
  resources.count(db, "checkpoint", /wal_checkpoint/iu);

function fixture(options: Parameters<typeof configureSqliteWalMaintenance>[1] = {}) {
  const databasePath = resources.file();
  const writer = open(databasePath);
  const maintenance = maintain(writer, { databasePath, ...options });
  writer.exec("CREATE TABLE events(value TEXT)");
  return { databasePath, writer, maintenance, sibling: open(databasePath) };
}

describe("idle WAL checkpoint ticks", () => {
  it("disarms clean ticks and keeps the first sibling write deadline through later writes", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const clock = sqliteSchedulerClock();
    const { writer, maintenance, sibling } = fixture();
    await clock.advanceBy(10_000);
    expect(maintenance.health?.state).toBe("complete");
    const periodicAtMs = 1_000 + 45 * 60_000;
    expect(clock.armedAtMs).toBe(periodicAtMs);
    await clock.advanceBy(10_000);
    expect(clock.armedAtMs).toBe(periodicAtMs);

    sibling.exec("BEGIN; INSERT INTO events VALUES ('first')");
    expect(clock.armedAtMs).toBe(periodicAtMs);
    sibling.exec("COMMIT");
    expect(clock.armedAtMs).toBe(31_000);
    await clock.advanceBy(5_000);
    sibling.exec("INSERT INTO events VALUES ('second')");
    expect(clock.armedAtMs).toBe(31_000);
    await clock.advanceBy(5_000);
    expect(maintenance.health?.state).toBe("complete");
    expect(clock.armedAtMs).toBe(periodicAtMs);

    await maintenance.stop();
    expect(clock.armedAtMs).toBeNull();
    sibling.exec("INSERT INTO events VALUES ('after-stop')");
    expect(clock.armedAtMs).toBeNull();
    expect(writer.prepare("SELECT value FROM events ORDER BY rowid").all()).toEqual([
      { value: "first" },
      { value: "second" },
      { value: "after-stop" },
    ]);
  });

  it("spreads first periodic passes while preserving their subsequent cadence", async () => {
    const clock = sqliteSchedulerClock();
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const first = fixture();
    random.mockReturnValue(0.5);
    const second = fixture();
    const checkpoints = [first.writer, second.writer].map(countCheckpoints);
    const counts = () => checkpoints.map((counter) => counter.counts.checkpoint);
    await clock.advanceBy(10_000);
    expect(counts()).toEqual([1, 1]);
    await clock.advanceBy(30 * 60_000 - 10_000);
    expect(counts()).toEqual([2, 1]);
    await clock.advanceBy(15 * 60_000);
    expect(counts()).toEqual([2, 2]);
    await clock.advanceBy(15 * 60_000);
    expect(counts()).toEqual([3, 2]);
  });

  it("skips completed idle ticks and resumes after writes on either connection", async () => {
    const clock = sqliteSchedulerClock();
    let admitted = true;
    const { writer, maintenance, sibling } = fixture({
      autoCheckpointPages: 0,
      runMaintenance: (operation) => admitted && operation(),
    });
    const statements = countCheckpoints(writer);
    await clock.advanceBy(10_000);
    expect(maintenance.health?.state).toBe("complete");
    expect(statements.counts.checkpoint).toBe(1);
    await clock.advanceBy(30_000);
    expect(statements.counts.checkpoint).toBe(1);

    sibling.exec("INSERT INTO events VALUES ('sibling')");
    admitted = false;
    await clock.advanceBy(10_000);
    expect(statements.counts.checkpoint).toBe(1);
    admitted = true;
    await clock.advanceBy(10_000);
    expect(statements.counts.checkpoint).toBe(2);
    expect(maintenance.health?.state).toBe("complete");
    writer.exec("INSERT INTO events VALUES ('owner')");
    await clock.advanceBy(10_000);
    expect(statements.counts.checkpoint).toBe(3);
    await clock.advanceBy(10_000);
    expect(statements.counts.checkpoint).toBe(3);
    expect(sibling.prepare("SELECT value FROM events ORDER BY rowid").all()).toEqual([
      { value: "sibling" },
      { value: "owner" },
    ]);
  });

  it("retries a blocked checkpoint after its reader releases without another write", async () => {
    const clock = sqliteSchedulerClock();
    const { writer, maintenance, sibling: reader } = fixture({ autoCheckpointPages: 0 });
    await clock.advanceBy(10_000);
    reader.exec("BEGIN");
    reader.prepare("SELECT value FROM events").all();
    writer.exec("INSERT INTO events VALUES ('retained')");
    await clock.advanceBy(10_000);
    expect(maintenance.health?.state).toBe("blocked");
    reader.exec("ROLLBACK");
    await clock.advanceBy(10_000);
    expect(maintenance.health?.state).toBe("complete");
    expect(maintenance.health?.checkpointedFrames).toBeGreaterThan(0);
  });

  it("shares completed frames across maintenance connections and invalidates them on sibling writes", () => {
    const options = { checkpointIntervalMs: 0, autoCheckpointPages: 0 };
    const { databasePath, writer, maintenance, sibling } = fixture(options);
    const siblingMaintenance = maintain(sibling, { databasePath, ...options });
    const statements = [writer, sibling].map(countCheckpoints);
    maintenance.maintainPeriodic?.(tick);
    siblingMaintenance.maintainPeriodic?.(tick);
    expect(statements.map(({ counts }) => counts.checkpoint)).toEqual([1, 0]);

    sibling.exec("INSERT INTO events VALUES ('sibling')");
    siblingMaintenance.maintainPeriodic?.(tick);
    maintenance.maintainPeriodic?.(tick);
    expect(statements.map(({ counts }) => counts.checkpoint)).toEqual([1, 1]);

    writer.exec("INSERT INTO events VALUES ('owner')");
    maintenance.maintainPeriodic?.(tick);
    siblingMaintenance.maintainPeriodic?.(tick);
    expect(statements.map(({ counts }) => counts.checkpoint)).toEqual([2, 1]);
    expect(sibling.prepare("SELECT value FROM events ORDER BY rowid").all()).toEqual([
      { value: "sibling" },
      { value: "owner" },
    ]);
  });

  it("stops retrying blocked frames after a sibling completes them without another write", () => {
    const options = { checkpointIntervalMs: 0, autoCheckpointPages: 0 };
    const { databasePath, writer, maintenance, sibling } = fixture(options);
    const siblingMaintenance = maintain(sibling, { databasePath, ...options });
    const reader = open(databasePath, true);
    const statements = countCheckpoints(writer);
    maintenance.maintainPeriodic?.(tick);
    reader.exec("BEGIN");
    reader.prepare("SELECT value FROM events").all();
    writer.exec("INSERT INTO events VALUES ('retained')");
    maintenance.maintainPeriodic?.(tick);
    siblingMaintenance.maintainPeriodic?.(tick);
    expect(maintenance.health?.state).toBe("blocked");
    expect(siblingMaintenance.health?.state).toBe("blocked");
    reader.exec("ROLLBACK");
    siblingMaintenance.maintainPeriodic?.(tick);
    expect(siblingMaintenance.health?.state).toBe("complete");
    expect(maintenance.maintainPeriodic?.(tick)?.checkpoint).toBeUndefined();
    expect(statements.counts.checkpoint).toBe(2);
  });

  it("keeps checkpointing untracked connections whose write revision is unknown", async () => {
    const clock = sqliteSchedulerClock();
    const databasePath = resources.file();
    const writer = resources.open(databasePath);
    maintain(writer, { databasePath });
    const statements = countCheckpoints(writer);
    for (let count = 1; count <= 3; count++) {
      await clock.advanceBy(10_000);
      expect(statements.counts.checkpoint).toBe(count);
    }
  });
  it("skips suspended short scans and rechecks eligibility without losing full inspection", async () => {
    let suspended = true;
    const checkpoint = vi.fn(() => ({ reclaimedPages: 0 }));
    const inspect = vi.fn(() => Promise.resolve(true));
    const { maintain: run } = createSqliteWalMaintenanceScheduler(
      resources.open(),
      checkpoint,
      (maxPages) => (suspended ? undefined : { maxPages, checkpointMode: "PASSIVE" }),
      () => {},
      (error) => {
        throw error;
      },
      inspect,
      () => {},
    );

    await run();
    expect(inspect).not.toHaveBeenCalled();
    suspended = false;
    const short = run();
    suspended = true;
    await short;
    expect(checkpoint).not.toHaveBeenCalled();
    suspended = false;
    const joined = run();
    suspended = true;
    await Promise.all([joined, run(512)]);
    expect(inspect.mock.calls).toEqual([["short"], ["short"], ["full"]]);
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it("inspects again before a full pass joining a short scan", async () => {
    const inspected = createDeferredCore<boolean>();
    const fullStarted = createDeferredCore();
    const fullDone = createDeferredCore<boolean>();
    const budgets: [number, boolean][] = [];
    const scan = vi.fn((mode: string) => {
      if (mode === "short") {
        return inspected.promise;
      }
      fullStarted.resolve();
      return fullDone.promise;
    });
    const { maintain: run } = createSqliteWalMaintenanceScheduler(
      resources.open(),
      (request, checked) => {
        budgets.push([request.maxPages, checked]);
        return { reclaimedPages: 0 };
      },
      (maxPages) => ({ maxPages, checkpointMode: "PASSIVE" }),
      () => {},
      (error) => {
        throw error;
      },
      scan,
      () => {},
    );
    const short = run();
    expect(scan).toHaveBeenCalledOnce();
    const periodic = run(512);
    expect(budgets).toEqual([]);
    inspected.resolve(true);
    await Promise.race([fullStarted.promise, periodic]);
    try {
      expect(scan.mock.calls).toEqual([["short"], ["full"]]);
      expect(budgets).toEqual([]);
    } finally {
      fullDone.resolve(false);
      await Promise.all([short, periodic]);
    }
    expect(budgets).toEqual([[512, false]]);
  });

  it("uses each continuation's inspection result only for its own batch", async () => {
    const observations: boolean[] = [];
    const scan = vi
      .fn(() => Promise.resolve(true))
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const { maintain: run } = createSqliteWalMaintenanceScheduler(
      resources.open(),
      (_, inspected) => {
        observations.push(inspected);
        return { reclaimedPages: 1 };
      },
      (maxPages) => ({ maxPages, checkpointMode: "PASSIVE" }),
      () => {},
      (error) => {
        throw error;
      },
      scan,
      () => {},
    );
    await run(3);
    expect(observations).toEqual([true, false, true]);
  });

  it("defers a full pass to the next lease after a queued short tick", async () => {
    const db = resources.open();
    const flush = registerDeferredSqliteWalWriteAdmission(db);
    const queued = createDeferredCore();
    const budgets: number[] = [];
    const scan = vi.fn(() => Promise.resolve(true));
    const { maintain: run } = createSqliteWalMaintenanceScheduler(
      db,
      ({ maxPages }, inspected) => {
        expect(inspected).toBe(false);
        budgets.push(maxPages);
        return { reclaimedPages: 0 };
      },
      (maxPages) => {
        if (maxPages > 0) {
          queued.resolve();
        }
        return { maxPages, checkpointMode: "PASSIVE" };
      },
      () => {},
      (error) => {
        throw error;
      },
      scan,
      () => {},
    );
    const short = run();
    await run(512);
    await run(512);
    expect(budgets).toEqual([]);
    expect(scan.mock.calls).toEqual([["deferred"], ["deferred"]]);
    flush(vi.fn());
    await Promise.race([queued.promise, short]);
    expect(budgets).toEqual([0]);
    flush(vi.fn());
    await short;
    expect(budgets).toEqual([0, 512]);
    expect(scan).toHaveBeenCalledTimes(2);
  });
});
