import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { constants } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  revokeSqliteDatabaseAdmissions,
  withSqliteDatabaseAdmissionExchange,
} from "./sqlite-database-admission.js";
import {
  sqliteMaintenanceFixture,
  sqliteSchedulerClock,
} from "./sqlite-maintenance-fixture.test-support.js";
import { refreshSqlitePlannerStatistics } from "./sqlite-planner-statistics.js";
import { runSqliteImmediateTransactionSync } from "./sqlite-transaction.js";
import {
  createSqliteWalMaintenanceScheduler,
  registerDeferredSqliteWalWriteAdmission,
} from "./sqlite-wal-write-admission.js";
import { configureSqliteWalMaintenance, EMERGENCY_SQLITE_WAL_BYTES } from "./sqlite-wal.js";
import { readDatabasePathIdentitySync } from "./sqlite-worker-identity.js";

const resources = sqliteMaintenanceFixture();
const tick = { maxPages: 0, checkpointMode: "PASSIVE" as const };
const open = (filename: string, readOnly = false) => resources.open(filename, { readOnly }, true);
const maintain = resources.maintain;
const countCheckpoints = (db: ReturnType<typeof open>) => observeCheckpoints(db);

function fixture(options: Parameters<typeof configureSqliteWalMaintenance>[1] = {}) {
  const databasePath = resources.file();
  const writer = open(databasePath);
  const maintenance = maintain(writer, { databasePath, ...options });
  writer.exec("CREATE TABLE events(value TEXT)");
  return { databasePath, writer, maintenance, sibling: open(databasePath) };
}

function observeCheckpoints(db: ReturnType<typeof open>, advance?: () => void) {
  const counter = trackSqliteStatementExecutions(db, ["checkpoint"], (sql) => {
    if (!/wal_checkpoint/iu.test(sql)) {
      return null;
    }
    if (sql.includes("wal_checkpoint(PASSIVE)")) {
      advance?.();
    }
    return "checkpoint";
  });
  resources.retain(counter.restore);
  return counter;
}

function checkpointClock(clock: ReturnType<typeof sqliteSchedulerClock>) {
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock.clock.monotonicNow() + elapsed);
  return (duration: number) => {
    elapsed = duration;
  };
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

  it.each([
    { duration: 400, delay: 10_000 },
    { duration: 3_000, delay: 60_000 },
  ])(
    "shares the $delay ms passive checkpoint delay only on the same database",
    async ({ duration, delay }) => {
      const clock = sqliteSchedulerClock();
      const setElapsed = checkpointClock(clock);
      const { writer, sibling, databasePath } = fixture();
      const delayed = observeCheckpoints(writer, () => setElapsed(duration));
      const other = fixture();
      const counts = [delayed, countCheckpoints(sibling), countCheckpoints(other.writer)];
      const checkpoints = () => counts.map((counter) => counter.counts.checkpoint);
      const onSharedDatabase = () =>
        checkpoints()
          .slice(0, 2)
          .reduce((a, b) => a + b, 0);

      await clock.advanceBy(5_000);
      maintain(sibling, { databasePath });
      await clock.advanceBy(5_000);
      expect(checkpoints()).toEqual([1, 0, 1]);
      sibling.exec("INSERT INTO events VALUES ('retained')");
      other.writer.exec("INSERT INTO events VALUES ('independent')");
      await clock.advanceBy(5_000);
      expect(checkpoints()).toEqual([1, 0, 1]);
      await clock.advanceBy(4_999);
      expect(onSharedDatabase()).toBe(1);
      await clock.advanceBy(1);
      expect(checkpoints()[2]).toBe(2);
      if (delay > 10_000) {
        await clock.advanceBy(delay - 10_001);
        expect(onSharedDatabase()).toBe(1);
        await clock.advanceBy(1);
      }
      expect(onSharedDatabase()).toBe(2);
      writer.exec("INSERT INTO events VALUES ('after')");
      await clock.advanceBy(10_000);
      expect(onSharedDatabase()).toBe(3);
      expect(sibling.prepare("SELECT value FROM events ORDER BY rowid").all()).toEqual([
        { value: "retained" },
        { value: "after" },
      ]);
    },
  );

  it.each([
    { idle: 5_000, delay: 10_000, revoke: true },
    { idle: 20_000, delay: 40_000, revoke: false },
    { idle: 70_000, delay: 10_000, revoke: false },
  ])(
    "uses the remaining deadline after an idle period of $idle ms",
    async ({ idle, delay, revoke }) => {
      const clock = sqliteSchedulerClock();
      const setElapsed = checkpointClock(clock);
      const { writer } = fixture();
      const { counts } = observeCheckpoints(writer, () => setElapsed(3_000));
      await clock.advanceBy(10_000);
      await clock.advanceBy(idle);
      if (revoke) {
        revokeSqliteDatabaseAdmissions(writer);
      }
      const exchange = vi.fn(() => {
        throw new Error("unexpected exchange during write");
      });
      withSqliteDatabaseAdmissionExchange(exchange, () =>
        writer.exec("INSERT INTO events VALUES ('resumed')"),
      );
      expect(exchange).not.toHaveBeenCalled();
      expect(clock.armedAtMs).toBe(1_000 + 10_000 + idle + delay);
      await clock.advanceBy(delay - 1);
      expect(counts.checkpoint).toBe(1);
      await clock.advanceBy(1);
      expect(counts.checkpoint).toBe(2);
    },
  );

  it("uses the handle's admission when its configured path points to another database", async () => {
    const clock = sqliteSchedulerClock();
    const setElapsed = checkpointClock(clock);
    const replacement = fixture();
    observeCheckpoints(replacement.writer, () => setElapsed(3_000));
    const original = fixture();
    await original.maintenance.stop();
    await clock.advanceBy(5_000);
    maintain(original.sibling, { databasePath: replacement.databasePath });
    const { counts } = countCheckpoints(original.sibling);
    await clock.advanceBy(10_000);
    expect(replacement.maintenance.health?.state).toBe("complete");
    expect(counts.checkpoint).toBe(1);
  });

  it("parks a clean sibling until the first write after a slow checkpoint", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const clock = sqliteSchedulerClock();
    const setElapsed = checkpointClock(clock);
    const { writer, sibling, databasePath } = fixture();
    const counters = [
      observeCheckpoints(writer, () => setElapsed(3_000)),
      countCheckpoints(sibling),
    ];
    const checkpoints = () => counters.reduce((sum, counter) => sum + counter.counts.checkpoint, 0);
    await clock.advanceBy(5_000);
    maintain(sibling, { databasePath });
    await clock.advanceBy(10_000);
    expect(clock.armedAtMs).toBe(1_000 + 45 * 60_000);
    await clock.advanceBy(54_000);
    sibling.exec("INSERT INTO events VALUES ('late')");
    await clock.advanceBy(9_999);
    expect(checkpoints()).toBe(1);
    await clock.advanceBy(1);
    expect(checkpoints()).toBe(2);
  });

  it("rechecks a pending sibling tick after the admission is revoked", async () => {
    const clock = sqliteSchedulerClock();
    const setElapsed = checkpointClock(clock);
    const { writer, maintenance, sibling, databasePath } = fixture();
    observeCheckpoints(writer, () => setElapsed(3_000));
    const { counts } = countCheckpoints(sibling);
    await clock.advanceBy(5_000);
    maintain(sibling, { databasePath });
    await clock.advanceBy(5_000);
    writer.exec("INSERT INTO events VALUES ('pending')");
    await clock.advanceBy(5_000);
    expect(counts.checkpoint).toBe(0);
    await maintenance.stop();
    await clock.advanceBy(1_000);
    revokeSqliteDatabaseAdmissions(sibling);
    sibling.exec("INSERT INTO events VALUES ('resumed')");
    await clock.advanceBy(9_999);
    sibling.exec("INSERT INTO events VALUES ('another')");
    expect(counts.checkpoint).toBe(0);
    await clock.advanceBy(1);
    expect(counts.checkpoint).toBe(1);
  });

  it("keeps deferred work off the queue until pending frames are due", async () => {
    const clock = sqliteSchedulerClock();
    const setElapsed = checkpointClock(clock);
    const { writer, sibling, maintenance } = fixture();
    observeCheckpoints(writer, () => setElapsed(3_000));
    const flush = registerDeferredSqliteWalWriteAdmission(sibling);
    const admit = vi.fn();
    const { counts } = countCheckpoints(sibling);
    await clock.advanceBy(5_000);
    maintain(sibling);
    await clock.advanceBy(5_000);
    writer.exec("INSERT INTO events VALUES ('pending')");
    await maintenance.stop();
    const early = clock.advanceBy(5_000);
    flush(admit);
    await early;
    expect(admit).not.toHaveBeenCalled();
    expect(clock.armedAtMs).toBe(71_000);
    await clock.advanceBy(54_999);
    expect(counts.checkpoint).toBe(0);
    const due = clock.advanceBy(1);
    flush(admit);
    await due;
    expect(admit).toHaveBeenCalledTimes(1);
    expect(counts.checkpoint).toBe(1);
  });

  it.each(["COMMIT", "ROLLBACK"])(
    "leaves pending frames for the next tick when a sibling writer settles with %s",
    async (finish) => {
      const clock = sqliteSchedulerClock();
      const { writer, sibling, maintenance } = fixture();
      const { counts } = countCheckpoints(writer);
      const other = countCheckpoints(fixture().writer);
      sibling.exec("BEGIN IMMEDIATE; INSERT INTO events VALUES ('in flight')");
      await clock.advanceBy(10_000);
      expect(counts.checkpoint).toBe(0);
      expect(other.counts.checkpoint).toBe(1);
      expect(maintenance.health).toBeUndefined();
      sibling.exec(finish);
      await clock.advanceBy(9_999);
      expect(counts.checkpoint).toBe(0);
      await clock.advanceBy(1);
      expect(counts.checkpoint).toBe(1);
      expect(maintenance.health?.state).toBe("complete");
      expect(writer.prepare("SELECT value FROM events").all()).toEqual(
        finish === "COMMIT" ? [{ value: "in flight" }] : [],
      );
    },
  );

  it("yields just one deferred worker tick to a sibling holding a write", async () => {
    const clock = sqliteSchedulerClock();
    const { writer, sibling, maintenance, databasePath } = fixture();
    const flush = registerDeferredSqliteWalWriteAdmission(writer, () =>
      readDatabasePathIdentitySync(databasePath),
    );
    const { counts } = countCheckpoints(writer);
    const advance = async () => {
      const scheduled = clock.advanceBy(10_000);
      const assertCurrent = vi.fn();
      flush(assertCurrent);
      expect(assertCurrent).toHaveBeenCalledOnce();
      await scheduled;
    };
    sibling.exec("BEGIN IMMEDIATE; INSERT INTO events VALUES ('held')");
    try {
      await advance();
      expect(maintenance.health).toBeUndefined();
      await advance();
      expect(maintenance.health).toBeDefined();
      expect(counts.checkpoint).toBe(0);
    } finally {
      sibling.exec("ROLLBACK");
    }
  });

  it("yields only one scheduled tick and still admits explicit checkpoints", async () => {
    const clock = sqliteSchedulerClock();
    const { writer, sibling, maintenance } = fixture();
    const { counts } = countCheckpoints(writer);
    sibling.exec("BEGIN IMMEDIATE; INSERT INTO events VALUES ('held')");
    try {
      await clock.advanceBy(10_000);
      expect(counts.checkpoint).toBe(0);
      await clock.advanceBy(10_000);
      expect(counts.checkpoint).toBe(1);
    } finally {
      sibling.exec("ROLLBACK");
    }
    writer.exec("INSERT INTO events VALUES ('explicit')");
    sibling.exec("BEGIN IMMEDIATE; INSERT INTO events VALUES ('held again')");
    try {
      maintenance.maintainPeriodic?.(tick);
      expect(counts.checkpoint).toBe(2);
    } finally {
      sibling.exec("ROLLBACK");
    }
  });

  it("finishes an explicit checkpoint without requesting missing tick state", () => {
    const { maintenance } = fixture();
    const exchange = vi.fn(() => {
      throw new Error("unavailable checkpoint state");
    });
    const completed = withSqliteDatabaseAdmissionExchange(exchange, () => maintenance.checkpoint());
    expect(completed).toBe(true);
    expect(maintenance.health?.state).toBe("complete");
    expect(exchange).not.toHaveBeenCalled();
  });

  it.each(["passive", "explicit", "reclaim"])(
    "allows a fresh yield after a sibling completes a %s checkpoint",
    async (mode) => {
      const clock = sqliteSchedulerClock();
      const { writer, sibling, databasePath } = fixture();
      const peer = maintain(sibling, { databasePath, checkpointIntervalMs: 0 });
      const { counts } = countCheckpoints(writer);
      sibling.exec("BEGIN IMMEDIATE; INSERT INTO events VALUES ('first')");
      await clock.advanceBy(10_000);
      expect(counts.checkpoint).toBe(0);
      sibling.exec("COMMIT");
      if (mode === "explicit") {
        expect(peer.checkpoint()).toBe(true);
      } else {
        peer.maintainPeriodic?.(mode === "reclaim" ? { ...tick, maxPages: 1 } : tick);
      }
      expect(peer.health?.state).toBe("complete");

      sibling.exec("INSERT INTO events VALUES ('next')");
      sibling.exec("BEGIN IMMEDIATE; INSERT INTO events VALUES ('second')");
      await clock.advanceBy(10_000);
      expect(counts.checkpoint).toBe(0);
      sibling.exec("COMMIT; BEGIN IMMEDIATE; INSERT INTO events VALUES ('third')");
      try {
        await clock.advanceBy(10_000);
        expect(counts.checkpoint).toBe(1);
      } finally {
        sibling.exec("ROLLBACK");
      }
    },
  );

  it.each([false, true])(
    "rechecks a sibling's deadline before a queued tick scans the writer (worker: %s)",
    async (worker) => {
      const clock = sqliteSchedulerClock();
      const setElapsed = checkpointClock(clock);
      const { writer, sibling, databasePath } = fixture();
      const flush = registerDeferredSqliteWalWriteAdmission(
        writer,
        worker ? () => readDatabasePathIdentitySync(databasePath) : undefined,
      );
      maintain(sibling, { databasePath });
      const completed = createDeferredCore();
      const checkpoints = [
        countCheckpoints(writer),
        observeCheckpoints(sibling, () => {
          setElapsed(3_000);
          completed.resolve();
        }),
      ];
      const queued = clock.advanceBy(10_000);
      await completed.promise;
      sibling.exec("INSERT INTO events VALUES ('queued')");
      const scan = process.platform === "linux" ? vi.spyOn(fs, "readdirSync") : undefined;
      const assertCurrent = vi.fn();
      flush(assertCurrent);
      expect(assertCurrent).toHaveBeenCalledOnce();
      if (scan) {
        expect(scan).not.toHaveBeenCalledWith("/proc/self/fd");
        scan.mockRestore();
      }
      await queued;
      expect(checkpoints.map(({ counts }) => counts.checkpoint)).toEqual([0, 1]);
    },
  );

  it.each([true, false])("excludes a slow maintenance access check (throws: %s)", async (fail) => {
    const clock = sqliteSchedulerClock();
    const setElapsed = checkpointClock(clock);
    const { writer, sibling, databasePath } = fixture({
      runMaintenance(operation) {
        setElapsed(3_000);
        if (fail) {
          throw new Error("access check failed");
        }
        return operation();
      },
    });
    const checkpoints = [writer, sibling].map(countCheckpoints);
    await clock.advanceBy(5_000);
    maintain(sibling, { databasePath });
    await clock.advanceBy(5_000);
    writer.exec("INSERT INTO events VALUES ('pending')");
    await clock.advanceBy(5_000);
    expect(checkpoints.map(({ counts }) => counts.checkpoint)).toEqual([fail ? 0 : 1, 1]);
  });

  it("excludes a deferred worker's admission wait from shared checkpoint time", async () => {
    const clock = sqliteSchedulerClock();
    const setElapsed = checkpointClock(clock);
    const { writer, sibling, databasePath } = fixture();
    const flush = registerDeferredSqliteWalWriteAdmission(writer);
    const checkpoints = [writer, sibling].map(countCheckpoints);
    await clock.advanceBy(5_000);
    maintain(sibling, { databasePath });
    const queued = clock.advanceBy(5_000);
    setElapsed(3_000);
    flush(vi.fn());
    await queued;
    writer.exec("INSERT INTO events VALUES ('fast')");
    await clock.advanceBy(5_000);
    expect(checkpoints.map(({ counts }) => counts.checkpoint)).toEqual([1, 1]);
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

  it("keeps the local slow checkpoint delay when admission is suspended", async () => {
    const clock = sqliteSchedulerClock();
    const setElapsed = checkpointClock(clock);
    const { writer } = fixture();
    writer.setAuthorizer(() => constants.SQLITE_OK);
    const { counts } = observeCheckpoints(writer, () => setElapsed(3_000));
    await clock.advanceBy(10_000);
    expect(counts.checkpoint).toBe(1);
    expect(clock.armedAtMs).toBe(71_000);
    await clock.advanceBy(59_999);
    expect(counts.checkpoint).toBe(1);
    await clock.advanceBy(1);
    expect(counts.checkpoint).toBe(2);
  });

  it("keeps a slow local deadline when the write listener resumes", async () => {
    const clock = sqliteSchedulerClock();
    const setElapsed = checkpointClock(clock);
    const { writer } = fixture();
    let cost = 0;
    const { counts } = observeCheckpoints(writer, () => setElapsed(cost));
    await clock.advanceBy(10_000);
    writer.exec("INSERT INTO events VALUES ('pending')");
    writer.setAuthorizer(() => constants.SQLITE_OK);
    cost = 3_000;
    await clock.advanceBy(10_000);
    expect(counts.checkpoint).toBe(2);
    writer.setAuthorizer(null);
    writer.exec("INSERT INTO events VALUES ('resumed')");
    expect(clock.armedAtMs).toBe(81_000);
    await clock.advanceBy(60_000);
    expect(counts.checkpoint).toBe(3);
  });

  it("schedules an untracked handle directly at its slow checkpoint deadline", async () => {
    const clock = sqliteSchedulerClock();
    const setElapsed = checkpointClock(clock);
    const databasePath = resources.file();
    const writer = resources.open(databasePath);
    maintain(writer, { databasePath });
    const { counts } = observeCheckpoints(writer, () => setElapsed(750));
    await clock.advanceBy(10_000);
    expect(counts.checkpoint).toBe(1);
    expect(clock.armedAtMs).toBe(26_000);
    await clock.advanceBy(14_999);
    expect(counts.checkpoint).toBe(1);
    await clock.advanceBy(1);
    expect(counts.checkpoint).toBe(2);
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

  it("reports planner contention separately from the checkpoint and recovers on the next pass", () => {
    const { writer, sibling, maintenance } = fixture({ checkpointIntervalMs: 0 });
    writer.exec("CREATE INDEX by_value ON events(value); INSERT INTO events VALUES ('a')");
    const run = () =>
      maintenance.maintainPeriodic?.({ ...tick, maxPages: 1 }, undefined, () => {
        runSqliteImmediateTransactionSync(writer, () => refreshSqlitePlannerStatistics(writer));
      });

    sibling.exec("BEGIN IMMEDIATE");
    try {
      const busy = run();
      expect(busy?.checkpoint?.health.state).toBe("complete");
      expect(busy?.deferred).toBeUndefined();
      expect(busy?.plannerStatisticsDeferred).toBe(true);
    } finally {
      sibling.exec("ROLLBACK");
    }

    const recovered = run();
    expect(recovered?.checkpoint?.health.state).toBe("complete");
    expect(recovered?.plannerStatisticsDeferred).toBeUndefined();
    expect(writer.prepare("SELECT stat FROM sqlite_stat1 WHERE idx='by_value'").get()?.stat).toBe(
      "1 1",
    );
  });

  it.each([0, 512])(
    "excludes admission waits from scheduled checkpoint timing (%i pages)",
    (maxPages) => {
      const setElapsed = checkpointClock(sqliteSchedulerClock());
      const { maintenance } = fixture({ checkpointIntervalMs: 0 });
      const maintainPlanner = vi.fn();
      const result = maintenance.maintainPeriodic?.(
        { ...tick, scheduled: true, maxPages },
        () => setElapsed(3000),
        maintainPlanner,
      );
      expect(result?.deferred).toBeUndefined();
      expect(maintainPlanner).toHaveBeenCalledTimes(maxPages ? 1 : 0);
    },
  );

  it.runIf(process.platform === "linux")(
    "excludes sidecar inspection from checkpoint backoff and reclamation time",
    () => {
      const setElapsed = checkpointClock(sqliteSchedulerClock());
      const { maintenance, writer, sibling, databasePath } = fixture({ checkpointIntervalMs: 0 });
      const peer = maintain(sibling, { databasePath, checkpointIntervalMs: 0 });
      const dirs: { readdirSync(pathname: fs.PathLike): string[] } = fs;
      const read = dirs.readdirSync.bind(dirs);
      let probes = 0;
      const scan = vi.spyOn(dirs, "readdirSync").mockImplementation((pathname) => {
        if (pathname === "/proc/self/fd") {
          setElapsed(++probes * 3_000);
        }
        return read(pathname);
      });
      try {
        const first = maintenance.maintainPeriodic?.({ ...tick, scheduled: true });
        expect(first?.checkpoint?.health.state).toBe("complete");
        expect(first?.deferred).toBeUndefined();
        writer.exec("INSERT INTO events VALUES ('after-probe')");
        const second = peer.maintainPeriodic?.({ ...tick, scheduled: true });
        expect(second?.checkpoint?.health.state).toBe("complete");
        expect(second?.deferred).toBeUndefined();
        const result = maintenance.reclaimFreePages({
          checkpointMode: "PASSIVE",
          maxPages: 8,
          yieldAfterCheckpointMs: 400,
        });
        expect(result.freePagesBefore).toBe(0);
        expect(result.checkpointMs).toBe(0);
        expect(probes).toBe(3);
      } finally {
        scan.mockRestore();
      }
    },
  );

  it("arms slow-checkpoint backoff and returns deferred for scheduled worker maintainPeriodic calls", async () => {
    const clock = sqliteSchedulerClock();
    const setElapsed = checkpointClock(clock);
    const { writer, maintenance, sibling, databasePath } = fixture({
      checkpointIntervalMs: 0,
      autoCheckpointPages: 0,
    });
    const peer = maintain(sibling, { databasePath, checkpointIntervalMs: 0 });
    let cost = 400;
    const statements = observeCheckpoints(writer, () => setElapsed(cost));

    writer.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;");
    writer.exec("INSERT INTO events VALUES ('first')");
    writer.exec("INSERT INTO events VALUES (zeroblob(65536)); DELETE FROM events");
    expect(Number(writer.prepare("PRAGMA freelist_count").get()?.freelist_count)).toBeGreaterThan(
      0,
    );
    const first = maintenance.maintainPeriodic?.({
      ...tick,
      maxPages: 512,
      continuation: true,
      scheduled: true,
    });
    expect(first?.reclaimedPages).toBe(0);
    expect(first?.deferred).toBe(true);
    expect(statements.counts.checkpoint).toBe(1);

    writer.exec("INSERT INTO events VALUES ('during-backoff')");
    expect(
      peer.maintainPeriodic?.({ ...tick, maxPages: 512, continuation: true, scheduled: true })
        ?.deferred,
    ).toBe(true);
    const skipped = maintenance.maintainPeriodic?.({ ...tick, scheduled: true });
    expect(skipped?.deferred).toBe(true);
    expect(statements.counts.checkpoint).toBe(1);

    const peerCheckpoints = countCheckpoints(sibling);
    const initialPeriodic = peer.maintainPeriodic?.({ ...tick, maxPages: 512, scheduled: true });
    expect(peerCheckpoints.counts.checkpoint).toBeGreaterThan(0);
    expect(initialPeriodic?.reclaimedPages).toBeGreaterThan(0);

    peer.maintainPeriodic?.({
      ...tick,
      maxPages: 512,
      continuation: true,
      scheduled: true,
      emergency: true,
    });
    expect(peerCheckpoints.counts.checkpoint).toBeGreaterThan(1);
    writer.exec("INSERT INTO events VALUES ('after-emergency')");
    cost = 0;
    setElapsed(0);
    await clock.advanceBy(10_400);
    const resumed = maintenance.maintainPeriodic?.({ ...tick, scheduled: true });
    expect(resumed?.deferred).toBeUndefined();
    expect(statements.counts.checkpoint).toBe(2);
  });

  it("defers chained TRUNCATE after a slow scheduled PASSIVE below emergency WAL size and recycles after backoff", async () => {
    const clock = sqliteSchedulerClock();
    const setElapsed = checkpointClock(clock);
    const { databasePath, writer, maintenance } = fixture({
      checkpointIntervalMs: 0,
      autoCheckpointPages: 0,
    });
    const journalSizeLimit = Number(
      writer.prepare("PRAGMA journal_size_limit;").get()?.journal_size_limit,
    );
    expect(journalSizeLimit).toBeGreaterThan(0);
    const modes: string[] = [];
    let slowPassive = true;
    const counter = trackSqliteStatementExecutions(writer, ["checkpoint"], (sql) => {
      const match = /wal_checkpoint\((PASSIVE|TRUNCATE)\)/iu.exec(sql);
      if (!match) {
        return null;
      }
      const mode = match[1]!.toUpperCase();
      modes.push(mode);
      if (mode === "PASSIVE" && slowPassive) {
        setElapsed(400);
      }
      return "checkpoint";
    });
    resources.retain(counter.restore);

    const realStatSync = fs.statSync.bind(fs);
    let simulatedWalBytes = journalSizeLimit + 8 * 1024 * 1024;
    const statSpy = vi.spyOn(fs, "statSync").mockImplementation(((
      target: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (rest.length === 0 && String(target) === `${databasePath}-wal`) {
        return { size: simulatedWalBytes } as fs.Stats;
      }
      return (realStatSync as (...args: unknown[]) => fs.Stats)(target, ...rest);
    }) as typeof fs.statSync);
    resources.retain(() => statSpy.mockRestore());

    writer.exec("INSERT INTO events VALUES ('oversized-but-not-emergency')");
    const deferredResult = maintenance.maintainPeriodic?.({ ...tick, scheduled: true });
    expect(deferredResult?.checkpoint?.health.walBytes).toBe(simulatedWalBytes);
    expect(deferredResult?.deferred).toBe(true);
    expect(modes).toEqual(["PASSIVE"]);

    slowPassive = false;
    setElapsed(0);
    await clock.advanceBy(10_400);
    if (process.platform === "linux") {
      const dirs: { readdirSync(pathname: fs.PathLike): string[] } = fs;
      const read = dirs.readdirSync.bind(dirs);
      vi.spyOn(dirs, "readdirSync").mockImplementationOnce((dir) => {
        setElapsed(3_000);
        return read(dir);
      });
    }
    const recycled = maintenance.maintainPeriodic?.({ ...tick, scheduled: true });
    expect(recycled?.deferred).toBeUndefined();
    expect(modes).toEqual(["PASSIVE", "PASSIVE", "TRUNCATE"]);

    modes.length = 0;
    slowPassive = true;
    setElapsed(0);
    simulatedWalBytes = EMERGENCY_SQLITE_WAL_BYTES;
    writer.exec("INSERT INTO events VALUES ('emergency-wal')");
    const emergencyResult = maintenance.maintainPeriodic?.({ ...tick, scheduled: true });
    expect(emergencyResult?.deferred).toBe(true);
    expect(modes).toEqual(["PASSIVE", "TRUNCATE"]);

    modes.length = 0;
    setElapsed(0);
    simulatedWalBytes = journalSizeLimit + 1;
    writer.exec("INSERT INTO events VALUES ('lagging-health')");
    maintenance.maintainPeriodic?.({ ...tick, scheduled: true, emergency: true });
    expect(modes).toEqual(["PASSIVE", "TRUNCATE"]);
  });

  it.each(["local", "worker"])(
    "rechecks %s tick eligibility after a short scan without losing full inspection",
    async (target) => {
      let suspended = true;
      const worker = vi.fn(async () => {});
      const checkpoint = vi.fn(() => ({ reclaimedPages: 0 }));
      const inspect = vi.fn(() => Promise.resolve(true));
      const { maintain: run } = createSqliteWalMaintenanceScheduler(
        resources.open(),
        target === "worker" ? worker : checkpoint,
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
      expect(worker).not.toHaveBeenCalled();
      suspended = false;
      const joined = run();
      suspended = true;
      await Promise.all([joined, run(512)]);
      expect(inspect.mock.calls).toEqual([["short"], ["short"], ["full"]]);
      expect(checkpoint).not.toHaveBeenCalled();
      expect(worker).not.toHaveBeenCalled();
      suspended = false;
      await run();
      expect(target === "worker" ? worker : checkpoint).toHaveBeenCalledOnce();
    },
  );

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
      (maxPages) => ({ maxPages, scheduled: true, checkpointMode: "PASSIVE" }),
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
        return { maxPages, scheduled: true, checkpointMode: "PASSIVE" };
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

  it("stops scheduler continuation passes immediately when a pass reports deferred", async () => {
    const databasePath = resources.file();
    const db = resources.open(databasePath);
    let calls = 0;
    const { maintain: run } = createSqliteWalMaintenanceScheduler(
      db,
      () => {
        calls += 1;
        return { reclaimedPages: 100, deferred: true };
      },
      (maxPages) => ({ maxPages, scheduled: true, checkpointMode: "PASSIVE" }),
      () => {},
      (error) => {
        throw error;
      },
      undefined,
      () => {},
    );
    await run(500);
    expect(calls).toBe(1);
  });
});
