import assert from "node:assert/strict";
import nativeFs, { fstatSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { nextEventLoopTurn, withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createEnteredGate, waitForGate } from "../agents/entered-gate.test-support.js";
import { observeMainThreadFs } from "../test-utils/main-thread-fs-spies.test-support.js";
import { createMainThreadStallMonitor } from "./main-thread-stall.js";
import * as databaseAdmission from "./sqlite-database-admission.js";
import type {
  AdmissionTaskInput,
  AdmissionTaskResult,
} from "./sqlite-database-admission.task.test-support.js";
import {
  holdCreatedFileCallback,
  holdFileOpenCallback,
} from "./sqlite-worker-fixture.test-support.js";
import * as workerIdentity from "./sqlite-worker-identity.js";
import * as operationAdmission from "./sqlite-worker-operation-admission.js";
import * as nativeLifetime from "./worker-native-lifecycle.js";
import * as taskHost from "./worker-task-host.js";
import { createOwnedWorkerTaskPool } from "./worker-task-pool.js";

const directories = useAutoCleanupTempDirTracker(afterEach);
const workerUrl = new URL("./sqlite-database-admission.task.test-support.ts", import.meta.url);

function createPool() {
  return createOwnedWorkerTaskPool<AdmissionTaskInput, AdmissionTaskResult>(
    { workerUrl, maxWorkers: 1, idleTimeoutMs: 0 },
    { retainedTransport: true },
  );
}

it("retains both descriptors when a synchronous lookup races database creation", async ({
  signal,
}) => {
  const location = path.join(directories.make("nested-create-race-"), "created.sqlite");
  using held = holdCreatedFileCallback(location);
  const pool = createPool();
  const result = pool.run({ path: location, nested: true, broker: true, writeProof: true }, {});
  let pair: number[] = [];
  let lookup: ReturnType<typeof databaseAdmission.retainSqliteDatabaseAdmissionForPath> = undefined;
  try {
    await waitForGate(held.entered, result, "Expected async creation", signal);
    let now = 0;
    const monitor = createMainThreadStallMonitor(() => now);
    const statSync = nativeFs.statSync;
    const stat = vi.spyOn(nativeFs, "statSync").mockImplementation((...args) => {
      if (args[0] === location) {
        now += 300;
      }
      return statSync(...args);
    });
    try {
      lookup = databaseAdmission.retainSqliteDatabaseAdmissionForPath(location);
      expect(monitor.drain().stalls).toEqual([
        expect.objectContaining({ task: "sync-wait:sqlite-path-admission", taskMs: 300 }),
      ]);
    } finally {
      stat.mockRestore();
      monitor.stop();
    }
    const [snapshot] = databaseAdmission.captureSqliteDatabaseAdmissions(undefined, { location });
    assert(snapshot && held.descriptor !== undefined);
    pair = [snapshot.descriptor, held.descriptor];
    expect(pair[0]).not.toBe(pair[1]);
    held.release();
    await withinTest(result, signal);
    using database = new DatabaseSync(location, { readOnly: true });
    expect(database.prepare("SELECT value FROM nested_creation_proof").get()).toEqual({
      value: 42,
    });
    for (const fd of pair) {
      expect(fstatSync(fd).isFile()).toBe(true);
    }
  } finally {
    held.release();
    await Promise.allSettled([result]);
    await pool.close();
    lookup?.release();
    databaseAdmission.retireSqliteDatabaseAdmissionForPath(location);
  }
  for (const fd of pair) {
    expect(() => fstatSync(fd)).toThrow(expect.objectContaining({ code: "EBADF" }));
  }
});

it.for(["creation", "read"] as const)(
  "reopens the database when its descriptor retires during %s admission",
  async (operation, { signal }) => {
    const directory = directories.make("admission-retired-");
    const location = path.join(directory, "source.sqlite");
    if (operation === "read") {
      new DatabaseSync(location).close();
    }
    const inspecting = createEnteredGate();
    const inspect = workerIdentity.inspectDatabasePathIdentity;
    let inspections = 0;
    using inspection = vi.spyOn(workerIdentity, "inspectDatabasePathIdentity");
    inspection.mockImplementation(async (...args) => {
      const observed = await inspect(...args);
      if (++inspections === 2) {
        await inspecting.wait();
      }
      return observed;
    });
    const created = vi.fn();
    const preparation = databaseAdmission.prepareSqliteDatabaseAdmissionAsync({
      location,
      assertCurrent() {},
      ...(operation === "creation" ? { create: { authorize() {}, created } } : {}),
    });
    let reused: number | undefined;
    try {
      await waitForGate(inspecting.entered, preparation, "Expected an open descriptor", signal);
      databaseAdmission.retireSqliteDatabaseAdmissionForPath(location);
      reused = nativeFs.openSync(path.join(directory, "other"), "w+");
      inspecting.release();
      const identity = await withinTest(preparation, signal);
      const [admission] = databaseAdmission.captureSqliteDatabaseAdmissions(undefined, {
        location,
      });
      assert(admission);
      expect(fstatSync(admission.descriptor, { bigint: true }).ino).toBe(
        nativeFs.statSync(location, { bigint: true }).ino,
      );
      expect(created.mock.calls).toEqual(operation === "creation" ? [[identity]] : []);
      databaseAdmission.retireSqliteDatabaseAdmissionForPath(location);
      expect(() => fstatSync(admission.descriptor)).toThrow(
        expect.objectContaining({ code: "EBADF" }),
      );
      expect(fstatSync(reused).isFile()).toBe(true);
    } finally {
      inspecting.release();
      await Promise.allSettled([preparation]);
      if (reused !== undefined) {
        nativeFs.closeSync(reused);
      }
    }
  },
);

it.for(["event", "pump"] as const)(
  "nested broker creation performs no main-thread Sync FS through %s delivery and cleanup",
  async (mode, { signal }) => {
    const databasePath = path.join(directories.make("nested-create-owner-"), "created.sqlite");
    const pool = createPool();
    const gate = new Int32Array(new SharedArrayBuffer(8));
    const tick = new Int32Array(new SharedArrayBuffer(4));
    const prepare = databaseAdmission.prepareSqliteDatabaseAdmissionAsync;
    const calls: boolean[] = [];
    let pumping = false;
    using preparation = vi.spyOn(databaseAdmission, "prepareSqliteDatabaseAdmissionAsync");
    preparation.mockImplementation((params) => {
      if (params.location === databasePath) {
        calls.push(pumping);
      }
      return prepare(params);
    });
    const observed = observeMainThreadFs();
    try {
      const task = pool.startTask(
        {
          path: databasePath,
          nested: true,
          broker: true,
          writeProof: true,
          ...(mode === "pump" ? { createPumpGate: gate.buffer } : {}),
        },
        {},
      );
      void task.result.catch(() => {});
      try {
        if (mode === "pump") {
          await withinTest(Promise.resolve(Atomics.waitAsync(gate, 0, 0, 10_000).value), signal);
          expect(Atomics.load(gate, 0)).toBe(1);
          Atomics.store(gate, 1, 1);
          Atomics.notify(gate, 1);
          const deadline = performance.now() + 10_000;
          while (
            calls.length === 0 &&
            task.read().status === "pending" &&
            performance.now() < deadline
          ) {
            pumping = true;
            try {
              task.service();
            } finally {
              pumping = false;
            }
            if (calls.length === 0) {
              Atomics.wait(tick, 0, 0, 2);
            }
          }
          expect(calls).toContain(true);
        }
        const reply = await withinTest(task.result, signal);
        expect(reply.threadId).toBeGreaterThan(0);
        expect(reply.sql.some((sql) => sql.includes("sqlite_schema"))).toBe(true);
      } finally {
        Atomics.store(gate, 1, 1);
        Atomics.notify(gate, 1);
        await task.release({ retire: true }).result;
      }
      await pool.close();
      expect(observed.calls()).toEqual({});
    } finally {
      Atomics.store(gate, 1, 1);
      Atomics.notify(gate, 1);
      await pool.close();
      observed[Symbol.dispose]();
    }
    using database = new DatabaseSync(databasePath, { readOnly: true });
    expect(database.prepare("SELECT value FROM nested_creation_proof").all()).toEqual([
      { value: 42 },
    ]);
  },
);

it("refuses nested creation when its actual task relay retires during physical preparation", async ({
  signal,
}) => {
  const databasePath = path.join(directories.make("nested-create-refused-"), "created.sqlite");
  const inspecting = createEnteredGate();
  let held = false;
  const inspect = workerIdentity.inspectDatabasePathIdentity;
  using inspection = vi.spyOn(workerIdentity, "inspectDatabasePathIdentity");
  inspection.mockImplementation(async (...args) => {
    const result = await inspect(...args);
    if (args[0] === databasePath && !held) {
      held = true;
      await inspecting.wait();
    }
    return result;
  });
  const relayRefused = vi.fn();
  const createRelay = operationAdmission.createSqliteDatabaseAdmissionRelay;
  using relayCapture = vi.spyOn(operationAdmission, "createSqliteDatabaseAdmissionRelay");
  relayCapture.mockImplementation((assertCurrent) =>
    createRelay(() => {
      try {
        assertCurrent();
      } catch (error) {
        relayRefused(error);
        throw error;
      }
    }),
  );
  const createHost = taskHost.createWorkerTaskHost;
  let host: ReturnType<typeof createHost> | undefined;
  using hostCapture = vi.spyOn(taskHost, "createWorkerTaskHost");
  hostCapture.mockImplementation((...args) => {
    host = createHost(...args);
    return host;
  });
  const createWorker = nativeLifetime.createRetainedNativeWorker;
  let worker: ReturnType<typeof createWorker> | undefined;
  using workerCapture = vi.spyOn(nativeLifetime, "createRetainedNativeWorker");
  workerCapture.mockImplementation((...args) => {
    const created = createWorker(...args);
    if (String(args[0]) === String(workerUrl)) {
      worker = created;
    }
    return created;
  });
  const pool = createPool();
  const result = pool.run({ path: databasePath, nested: true, broker: true, writeProof: true }, {});
  const outcome = Promise.allSettled([result]);
  try {
    await waitForGate(
      inspecting.entered,
      result,
      "Nested creation bypassed async qualification",
      signal,
    );
    assert(host && worker, "Expected the actual host and outer task worker");
    host.workerRetiring(worker, "closed");
    inspecting.release();
    await withinTest(outcome, signal);
    await expect(result).rejects.toThrow("SQLite admission facts exchange failed");
    expect(relayRefused).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "SQLite creation relay's task worker is retiring",
      }),
    );
    await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    inspecting.release();
    await outcome;
    await pool.close();
  }
});

it.for([
  ["creation", "queued work"],
  ["creation", "pool close"],
  ["read", "pool close"],
] as const)(
  "joins nested accepted %s after real worker exit before releasing %s",
  async ([operation, mode], { signal }) => {
    const databasePath = path.join(directories.make("nested-create-exit-"), "created.sqlite");
    if (operation === "read") {
      new DatabaseSync(databasePath).close();
    }
    using creation = holdFileOpenCallback(databasePath, operation === "read" ? "r" : "wx+");
    const createWorker = nativeLifetime.createRetainedNativeWorker;
    let worker: ReturnType<typeof createWorker> | undefined;
    using workerCapture = vi.spyOn(nativeLifetime, "createRetainedNativeWorker");
    workerCapture.mockImplementation((...args) => {
      const created = createWorker(...args);
      if (String(args[0]) === String(workerUrl)) {
        worker = created;
      }
      return created;
    });
    const pool = createPool();
    const result = pool.run(
      { path: databasePath, nested: true, broker: true, writeProof: true },
      {},
    );
    const completed = vi.fn();
    const outcome = Promise.allSettled([result]).then((value) => {
      completed();
      return value;
    });
    let next: Promise<AdmissionTaskResult> | undefined;
    let closing: Promise<void> | undefined;
    const nextCompleted = vi.fn();
    const closed = vi.fn();
    try {
      await waitForGate(
        creation.entered,
        result,
        "Nested creation bypassed callback descriptor ownership",
        signal,
      );
      expect((await fs.stat(databasePath)).size).toBe(0);
      assert(worker, "Expected the actual creating outer worker");
      const creatingWorker = worker;
      const stopped = new Promise<void>((resolve) => {
        creatingWorker.once("exit", () => resolve());
      });
      if (mode === "queued work") {
        next = pool.run({}, {}).then((value) => {
          nextCompleted();
          return value;
        });
        void next.catch(() => {});
      }
      await withinTest(creatingWorker.terminate(), signal);
      await withinTest(stopped, signal);
      await nextEventLoopTurn();
      expect(completed).not.toHaveBeenCalled();
      expect(pool.getSnapshot().workersCreated).toBe(1);
      expect(pool.getSnapshot().pendingTasks).toBe(mode === "queued work" ? 2 : 1);
      expect(nextCompleted).not.toHaveBeenCalled();
      if (mode === "pool close") {
        closing = pool.close().then(closed);
        await nextEventLoopTurn();
        expect(closed).not.toHaveBeenCalled();
      }
      creation.release();
      expect((await withinTest(outcome, signal))[0]).toMatchObject({ status: "rejected" });
      if (next) {
        expect((await withinTest(next, signal)).threadId).toBeGreaterThan(0);
        expect(nextCompleted).toHaveBeenCalledOnce();
        expect(pool.getSnapshot().workersCreated).toBe(2);
      }
      await withinTest(closing ?? pool.close(), signal);
      expect(completed).toHaveBeenCalledOnce();
      expect(pool.getSnapshot().pendingTasks).toBe(0);
      expect((await fs.stat(databasePath)).size).toBe(0);
    } finally {
      creation.release();
      await outcome;
      if (next) {
        await Promise.allSettled([next]);
      }
      await (closing ?? pool.close());
    }
  },
);
