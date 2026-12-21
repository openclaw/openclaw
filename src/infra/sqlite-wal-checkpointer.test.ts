import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { setEnvironmentData, type Worker } from "node:worker_threads";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { describe, expect, it, vi } from "vitest";
import * as bunSqliteLibrary from "./bun-sqlite-library.js";
import {
  serveSqliteWalCheckpointerInProcess,
  sqliteMaintenanceFixture,
  sqliteSchedulerClock,
} from "./sqlite-maintenance-fixture.test-support.js";
import { ensureSqliteWalCheckpointer } from "./sqlite-wal-checkpointer-server.js";
import {
  connectSqliteWalCheckpointer,
  SQLITE_WAL_CHECKPOINTER_SLOT,
  SQLITE_WAL_CHECKPOINTER_UNAVAILABLE,
} from "./sqlite-wal-checkpointer.js";
import {
  DEFAULT_SQLITE_WAL_AUTOCHECKPOINT_PAGES,
  registerDeferredSqliteWalWriteAdmission,
} from "./sqlite-wal-write-admission.js";
import * as workerCpu from "./worker-cpu.js";

const resources = sqliteMaintenanceFixture();

function writerWithCheckpointer(options: Parameters<typeof resources.maintain>[1] = {}) {
  resources.retain(serveSqliteWalCheckpointerInProcess());
  const databasePath = resources.file();
  const writer = resources.open(databasePath, {}, true);
  const maintenance = resources.maintain(writer, {
    databasePath,
    offThreadCheckpoint: true,
    ...options,
  });
  writer.exec("CREATE TABLE events(value TEXT)");
  const flush = registerDeferredSqliteWalWriteAdmission(writer);
  const writerCheckpoints = resources.count(writer, "checkpoint", /wal_checkpoint/iu);
  return { databasePath, writer, maintenance, flush, writerCheckpoints };
}

describe("SQLite WAL checkpointer thread", () => {
  it("runs a writer's pending tick off the writer, never inside its operation flush", async () => {
    const clock = sqliteSchedulerClock();
    const { writer, maintenance, flush, writerCheckpoints } = writerWithCheckpointer();
    writer.exec("INSERT INTO events VALUES ('patch')");

    const tick = clock.advanceBy(10_000);
    flush(() => {});
    await tick;
    await vi.waitFor(() => expect(maintenance.health?.state).toBe("complete"));
    flush(() => {});

    expect(maintenance.health?.logFrames).toBeGreaterThan(0);
    expect(maintenance.health?.checkpointedFrames).toBe(maintenance.health?.logFrames);
    expect(writerCheckpoints.counts.checkpoint).toBe(0);
  });

  it("keeps the owner's maintenance gate in front of delegated checkpoints", async () => {
    const clock = sqliteSchedulerClock();
    let allowed = false;
    const { writer, maintenance } = writerWithCheckpointer({
      runMaintenance: (operation) => allowed && operation(),
    });
    writer.exec("INSERT INTO events VALUES ('patch')");

    await clock.advanceBy(10_000);
    expect(maintenance.health).toBeUndefined();

    allowed = true;
    await clock.advanceBy(10_000);
    await vi.waitFor(() => expect(maintenance.health?.state).toBe("complete"));
  });

  it("refuses a file that replaced the writer's database before its first tick", async () => {
    const clock = sqliteSchedulerClock();
    const { databasePath, writer, maintenance } = writerWithCheckpointer();
    writer.exec("INSERT INTO events VALUES ('patch')");
    const copy = `${databasePath}.copy`;
    fs.copyFileSync(databasePath, copy);
    fs.renameSync(databasePath, `${databasePath}.moved`);
    fs.renameSync(copy, databasePath);

    await clock.advanceBy(10_000);
    await clock.advanceBy(10_000);

    expect(maintenance.health).toBeUndefined();
  });

  it("retires a client that never submitted work without waiting on the checkpointer", async () => {
    const databasePath = resources.file();
    resources.open(databasePath, {}, true);
    const slot = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(slot, 0, 1); // Marked serving, but nothing replies.
    setEnvironmentData(SQLITE_WAL_CHECKPOINTER_SLOT, slot.buffer);
    try {
      const client = expectDefined(connectSqliteWalCheckpointer(databasePath), "client");
      const release = client.release();
      const hung = new Promise((resolve) => {
        setTimeout(resolve, 1_000, "hung");
      });
      await expect(Promise.race([release, hung])).resolves.toBeUndefined();
    } finally {
      setEnvironmentData(SQLITE_WAL_CHECKPOINTER_SLOT, undefined);
    }
  });

  it("keeps a checkpointer launch failure out of the caller", () => {
    vi.useFakeTimers();
    const launch = vi.spyOn(workerCpu, "createCpuTrackedWorker").mockImplementation(() => {
      throw new Error("no threads available");
    });
    try {
      expect(() => ensureSqliteWalCheckpointer()).not.toThrow();
      expect(launch).toHaveBeenCalledOnce();
    } finally {
      launch.mockRestore();
      vi.clearAllTimers();
      vi.useRealTimers();
      setEnvironmentData(SQLITE_WAL_CHECKPOINTER_SLOT, undefined);
    }
  });

  it("serves writers opened before and during a failed startup once the retry serves", async () => {
    // Fresh module state: the retry owner keeps its pending retry at module level.
    vi.resetModules();
    const freshWorkerCpu = await import("./worker-cpu.js");
    const server = await import("./sqlite-wal-checkpointer-server.js");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const clock = sqliteSchedulerClock();
    const failedStart = Object.assign(new EventEmitter(), { unref: () => {} });
    let stopServing: (() => void) | undefined;
    const launch = vi
      .spyOn(freshWorkerCpu, "createCpuTrackedWorker")
      .mockImplementationOnce(() => failedStart as unknown as Worker)
      .mockImplementationOnce((_url, options) => {
        // SAFETY: ensureSqliteWalCheckpointer passes the slot buffer as workerData.
        const workerData = options?.workerData as { slot: SharedArrayBuffer } | undefined;
        stopServing = server.serveSqliteWalCheckpointer(
          new Int32Array(expectDefined(workerData, "workerData").slot),
        );
        return Object.assign(new EventEmitter(), { unref: () => {} }) as unknown as Worker;
      });
    const openWriter = () => {
      const databasePath = resources.file();
      const writer = resources.open(databasePath, {}, true);
      const maintenance = resources.maintain(writer, {
        databasePath,
        offThreadCheckpoint: true,
        autoCheckpointPages: 0,
      });
      writer.exec("CREATE TABLE events(value TEXT)");
      const checkpoints = resources.count(writer, "checkpoint", /wal_checkpoint/iu);
      const autoCheckpoint = () =>
        writer.prepare("PRAGMA wal_autocheckpoint").get()?.wal_autocheckpoint;
      return { writer, maintenance, checkpoints, autoCheckpoint };
    };
    try {
      server.ensureSqliteWalCheckpointer();
      const starting = openWriter();
      // A starting checkpointer does not serve yet, so SQLite's bound stays on.
      expect(starting.autoCheckpoint()).toBe(DEFAULT_SQLITE_WAL_AUTOCHECKPOINT_PAGES);

      failedStart.emit("exit", 1);
      const unavailable = openWriter();
      expect(unavailable.autoCheckpoint()).toBe(DEFAULT_SQLITE_WAL_AUTOCHECKPOINT_PAGES);
      for (const { writer } of [starting, unavailable]) {
        writer.exec("INSERT INTO events VALUES ('during outage')");
      }
      await clock.advanceBy(10_000);
      // During the outage both writers keep SQLite's bound.
      expect(starting.autoCheckpoint()).toBe(DEFAULT_SQLITE_WAL_AUTOCHECKPOINT_PAGES);
      expect(starting.maintenance.health).toBeUndefined();
      expect(unavailable.maintenance.health).toBeUndefined();

      vi.advanceTimersByTime(60_000);
      expect(launch).toHaveBeenCalledTimes(2);
      for (const { writer } of [starting, unavailable]) {
        writer.exec("INSERT INTO events VALUES ('after retry')");
      }
      await clock.advanceBy(10_000);
      for (const served of [starting, unavailable]) {
        await vi.waitFor(() => expect(served.maintenance.health?.state).toBe("complete"));
        expect(served.maintenance.health?.checkpointedFrames).toBe(
          served.maintenance.health?.logFrames,
        );
        expect(served.autoCheckpoint()).toBe(0);
        expect(served.checkpoints.counts.checkpoint).toBe(0);
      }
    } finally {
      stopServing?.();
      launch.mockRestore();
      vi.clearAllTimers();
      vi.useRealTimers();
      setEnvironmentData(SQLITE_WAL_CHECKPOINTER_SLOT, undefined);
    }
  });

  it("keeps SQLite's autocheckpoint bound only for writers no checkpointer serves", () => {
    const autoCheckpoint = (db: DatabaseSync) =>
      db.prepare("PRAGMA wal_autocheckpoint").get()?.wal_autocheckpoint;
    const openAgentLikeWriter = () => {
      const databasePath = resources.file();
      const writer = resources.open(databasePath, {}, true);
      resources.maintain(writer, {
        databasePath,
        offThreadCheckpoint: true,
        autoCheckpointPages: 0,
      });
      return writer;
    };

    expect(autoCheckpoint(openAgentLikeWriter())).toBe(DEFAULT_SQLITE_WAL_AUTOCHECKPOINT_PAGES);

    const slot = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(slot, 0, SQLITE_WAL_CHECKPOINTER_UNAVAILABLE);
    setEnvironmentData(SQLITE_WAL_CHECKPOINTER_SLOT, slot.buffer);
    try {
      expect(autoCheckpoint(openAgentLikeWriter())).toBe(DEFAULT_SQLITE_WAL_AUTOCHECKPOINT_PAGES);
    } finally {
      setEnvironmentData(SQLITE_WAL_CHECKPOINTER_SLOT, undefined);
    }

    const { writer } = writerWithCheckpointer({ autoCheckpointPages: 0 });
    expect(autoCheckpoint(writer)).toBe(0);
  });

  it("connects no writer on runtimes that never run a checkpointer", () => {
    const databasePath = resources.file();
    resources.open(databasePath, {}, true);
    const capabilities = vi
      .spyOn(bunSqliteLibrary, "getSqliteRuntimeCapabilities")
      .mockReturnValue({
        explicitSqliteCloseReleasesNativeResources: false,
        decided: true,
        reason: "test: conservative close",
      });
    const slot = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(slot, 0, SQLITE_WAL_CHECKPOINTER_UNAVAILABLE);
    setEnvironmentData(SQLITE_WAL_CHECKPOINTER_SLOT, slot.buffer);
    try {
      expect(connectSqliteWalCheckpointer(databasePath)).toBeUndefined();
    } finally {
      capabilities.mockRestore();
      setEnvironmentData(SQLITE_WAL_CHECKPOINTER_SLOT, undefined);
    }
  });

  it("never checkpoints on the writer's thread when no checkpointer serves", async () => {
    const clock = sqliteSchedulerClock();
    const databasePath = resources.file();
    const writer = resources.open(databasePath, {}, true);
    resources.maintain(writer, { databasePath, offThreadCheckpoint: true });
    writer.exec("CREATE TABLE events(value TEXT)");
    const flush = registerDeferredSqliteWalWriteAdmission(writer);
    const writerCheckpoints = resources.count(writer, "checkpoint", /wal_checkpoint/iu);
    writer.exec("INSERT INTO events VALUES ('patch')");

    const tick = clock.advanceBy(10_000);
    flush(() => {});
    await tick;
    flush(() => {});

    expect(writerCheckpoints.counts.checkpoint).toBe(0);
  });

  it("releases the checkpointer's connection before the writer's final checkpoint", async () => {
    const clock = sqliteSchedulerClock();
    const { databasePath, writer, maintenance } = writerWithCheckpointer();
    writer.exec("INSERT INTO events VALUES ('patch')");
    await clock.advanceBy(10_000);
    await vi.waitFor(() => expect(maintenance.health?.state).toBe("complete"));

    await maintenance.stop();
    maintenance.close({ checkpointMode: "TRUNCATE" });
    writer.close();

    // SQLite removes the WAL only when its last connection closes.
    expect(fs.existsSync(`${databasePath}-wal`)).toBe(false);
  });
});
