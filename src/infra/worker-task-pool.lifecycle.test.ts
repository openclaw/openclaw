import { afterEach, expect, it } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { getWorkerComputeCapacity } from "./worker-task-capacity.js";
import { workerTaskPoolEntrypoints } from "./worker-task-pool-runtime.test-support.js";
import { WorkerTaskPool } from "./worker-task-pool.js";
import type { PoolFixtureInput, PoolFixtureResult } from "./worker-task-pool.test-support.js";

const workerUrl = resolveRuntimeWorkerUrl(workerTaskPoolEntrypoints.worker);
const pools: Array<WorkerTaskPool<PoolFixtureInput, PoolFixtureResult>> = [];

function createPool() {
  const computeCapacity = getWorkerComputeCapacity();
  const pool = new WorkerTaskPool<PoolFixtureInput, PoolFixtureResult>({
    workerUrl,
    maxWorkers: 1,
    sharedCompute: true,
    idleTimeoutMs: 0,
  });
  pools.push(pool);
  return { pool, computeCapacity };
}

function assertClean(
  pool: WorkerTaskPool<PoolFixtureInput, PoolFixtureResult>,
  computeCapacity: ReturnType<typeof getWorkerComputeCapacity>,
) {
  expect(pool.getSnapshot()).toMatchObject({ activeTasks: 0, pendingTasks: 0 });
  expect(computeCapacity.getSnapshot()).toMatchObject({ active: 0, pendingBytes: 0 });
}

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
});

it("1. completes a normal worker task and releases all resources", async () => {
  const { pool, computeCapacity } = createPool();
  await expect(
    pool.run({ label: "normal" }, { inputBytes: 64, timeoutMs: 5_000 }),
  ).resolves.toMatchObject({ label: "normal" });
  assertClean(pool, computeCapacity);
  await expect(pool.run({ label: "reused" }, { inputBytes: 8 })).resolves.toMatchObject({
    label: "reused",
  });
  assertClean(pool, computeCapacity);
});

it("2. rejects a timed-out stuck input preparation and releases custody once preparation settles", async () => {
  const { pool, computeCapacity } = createPool();
  const stuck = createDeferredCore<PoolFixtureInput>();
  const result = pool.run(async () => stuck.promise, {
    inputBytes: 64,
    timeoutMs: 100,
  });
  const outcome = Promise.allSettled([result]);

  await expect(result).rejects.toMatchObject({ code: "timeout" });
  await outcome;
  // Documented custody contract: admission is retained until the host input
  // preparation settles or the native worker exits.
  expect(pool.getSnapshot().pendingTasks).toBe(1);
  expect(computeCapacity.getSnapshot().pendingBytes).toBe(64);

  stuck.resolve({ label: "late" });
  await expect.poll(() => pool.getSnapshot().pendingTasks).toBe(0);
  expect(computeCapacity.getSnapshot()).toMatchObject({ active: 0, pendingBytes: 0 });
  await expect(pool.run({ label: "next" }, { inputBytes: 8 })).resolves.toMatchObject({
    label: "next",
  });
  assertClean(pool, computeCapacity);
}, 15_000);

it("3. times out and releases resources when the real worker never sends a completion message", async () => {
  const { pool, computeCapacity } = createPool();
  // Warm the worker so startup time is not charged against the active-task timeout.
  await expect(pool.run({ label: "warm" }, { inputBytes: 8 })).resolves.toMatchObject({
    label: "warm",
  });
  const counters = new Int32Array(new SharedArrayBuffer(8));
  const result = pool.run(
    { label: "blocked", counters: counters.buffer, wait: true },
    { inputBytes: 64, timeoutMs: 150 },
  );
  const outcome = Promise.allSettled([result]);
  await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
  await expect(result).rejects.toMatchObject({ code: "timeout" });
  await outcome;
  assertClean(pool, computeCapacity);
  Atomics.store(counters, 1, 1);
  Atomics.notify(counters, 1);
  await expect(pool.run({ label: "after-timeout" }, { inputBytes: 8 })).resolves.toMatchObject({
    label: "after-timeout",
  });
  assertClean(pool, computeCapacity);
}, 15_000);

it("4. cancels an active real worker task and releases resources", async () => {
  const { pool, computeCapacity } = createPool();
  await expect(pool.run({ label: "warm" }, { inputBytes: 8 })).resolves.toMatchObject({
    label: "warm",
  });
  const counters = new Int32Array(new SharedArrayBuffer(8));
  const controller = new AbortController();
  const cancelReason = new Error("turn cancelled");
  const result = pool.run(
    { label: "cancelled", counters: counters.buffer, wait: true },
    { inputBytes: 64, signal: controller.signal },
  );
  const outcome = Promise.allSettled([result]);
  await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
  controller.abort(cancelReason);
  await expect(result).rejects.toBe(cancelReason);
  await outcome;
  assertClean(pool, computeCapacity);
  Atomics.store(counters, 1, 1);
  Atomics.notify(counters, 1);
  await expect(pool.run({ label: "after-cancel" }, { inputBytes: 8 })).resolves.toMatchObject({
    label: "after-cancel",
  });
  assertClean(pool, computeCapacity);
}, 15_000);

it("5. recovers resources and worker slot after real worker exit", async () => {
  const { pool, computeCapacity } = createPool();
  const result = pool.run({ label: "crash", exitCode: 77 }, { inputBytes: 64 });
  const outcome = Promise.allSettled([result]);
  await expect(result).rejects.toThrow();
  await outcome;
  assertClean(pool, computeCapacity);
  await expect(pool.run({ label: "recovered" }, { inputBytes: 8 })).resolves.toMatchObject({
    label: "recovered",
  });
  assertClean(pool, computeCapacity);
}, 15_000);

it("6. completes a delayed host exchange response and releases resources", async () => {
  const { pool, computeCapacity } = createPool();
  const response = createDeferredCore<{ input: null; timeoutMs: number }>();
  const entered = createDeferredCore<void>();
  const result = pool.run(
    { label: "exchange", exchanges: 1 },
    {
      inputBytes: 64,
      timeoutMs: 2_000,
      onRequest: () => {
        entered.resolve();
        return response.promise;
      },
    },
  );
  const outcome = Promise.allSettled([result]);
  await entered.promise;
  expect(pool.getSnapshot().activeTasks).toBe(1);
  response.resolve({ input: null, timeoutMs: 2_000 });
  await expect(result).resolves.toMatchObject({ label: "exchange" });
  await outcome;
  assertClean(pool, computeCapacity);
}, 15_000);

it("7. times out an active task and ignores its late fixture completion", async () => {
  const { pool, computeCapacity } = createPool();
  // Warm the worker so startup time is not charged against the active-task timeout.
  await expect(pool.run({ label: "warm" }, { inputBytes: 8 })).resolves.toMatchObject({
    label: "warm",
  });
  const counters = new Int32Array(new SharedArrayBuffer(8));
  const result = pool.run(
    { label: "late-completion", counters: counters.buffer, wait: true },
    { inputBytes: 64, timeoutMs: 150 },
  );
  const outcome = Promise.allSettled([result]);
  await expect.poll(() => Atomics.load(counters, 0)).toBe(1);
  await expect(result).rejects.toMatchObject({ code: "timeout" });
  // Release the fixture only after timeout rejection and retirement.
  Atomics.store(counters, 1, 1);
  Atomics.notify(counters, 1);
  await outcome;
  assertClean(pool, computeCapacity);
}, 15_000);

it("8. releases resources when input preparation fails synchronously or asynchronously", async () => {
  const { pool, computeCapacity } = createPool();
  for (const fail of [
    () => {
      throw new Error("sync preparation failure");
    },
    async () => {
      throw new Error("async preparation failure");
    },
  ]) {
    await expect(pool.run(fail, { inputBytes: 64 })).rejects.toThrow(/preparation failure/);
    assertClean(pool, computeCapacity);
  }
  await expect(pool.run({ label: "after-failure" }, { inputBytes: 8 })).resolves.toMatchObject({
    label: "after-failure",
  });
  assertClean(pool, computeCapacity);
}, 15_000);

it("9. releases resources when postMessage cannot clone the worker input", async () => {
  const { pool, computeCapacity } = createPool();
  await expect(
    pool.run({ label: "uncloneable", bad: () => {} } as unknown as PoolFixtureInput, {
      inputBytes: 64,
    }),
  ).rejects.toThrow();
  assertClean(pool, computeCapacity);
  await expect(pool.run({ label: "after-clone-error" }, { inputBytes: 8 })).resolves.toMatchObject({
    label: "after-clone-error",
  });
  assertClean(pool, computeCapacity);
}, 15_000);

it("10. does not double-release resources when abort, timeout and completion coincide", async () => {
  const { pool, computeCapacity } = createPool();
  const stuck = createDeferredCore<PoolFixtureInput>();
  const controller = new AbortController();
  const reason = new Error("duplicate finish abort");
  const result = pool.run(async () => stuck.promise, {
    inputBytes: 64,
    timeoutMs: 100,
    signal: controller.signal,
  });
  const outcome = Promise.allSettled([result]);
  await expect(result).rejects.toMatchObject({ code: "timeout" });
  controller.abort(reason);
  stuck.resolve({ label: "late" });
  await outcome;
  await expect.poll(() => pool.getSnapshot().pendingTasks).toBe(0);
  assertClean(pool, computeCapacity);
  await expect(pool.run({ label: "final" }, { inputBytes: 8 })).resolves.toMatchObject({
    label: "final",
  });
  assertClean(pool, computeCapacity);
}, 15_000);
