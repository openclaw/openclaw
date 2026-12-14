import { Session } from "node:inspector/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  calls: 0,
  heapLimit: 2 * 1024 ** 3,
  heapBias: undefined as number | undefined,
  realHeapUsed: undefined as (() => number) | undefined,
  rejectBoundary: false,
  prepare: undefined as (() => void) | undefined,
  start: undefined as (() => void) | undefined,
  stop: undefined as (() => void) | undefined,
  snapshot: undefined as (() => unknown) | undefined,
}));
vi.mock("node:v8", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:v8")>();
  state.realHeapUsed = () => actual.getHeapStatistics().used_heap_size;
  return {
    ...actual,
    getHeapStatistics: vi.fn(() => {
      state.calls += 1;
      return {
        heap_size_limit: state.heapLimit,
        used_heap_size:
          state.heapBias === undefined
            ? state.calls < 2
              ? 512 * 1024 ** 2
              : Math.floor(state.heapLimit * 0.8)
            : actual.getHeapStatistics().used_heap_size + state.heapBias,
      };
    }),
  };
});
vi.mock("node:worker_threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:worker_threads")>()),
  isMainThread: true,
}));
vi.mock("../../scripts/perf/team-shape-heap-containment.ts", () => ({
  requireDedicatedHeapBoundary: vi.fn(() => {
    expect(state.calls).toBe(0);
    if (state.rejectBoundary) {
      throw new Error("unverified boundary");
    }
  }),
}));
vi.mock("../../scripts/perf/sre-preload-evidence.mjs", () => ({
  installPreloadEvidence: vi.fn(
    (
      _mode: string,
      _source: URL,
      start: () => void,
      stop: () => void,
      snapshot: () => unknown,
      prepare: () => void,
    ) => {
      state.prepare = prepare;
      state.start = start;
      state.stop = stop;
      state.snapshot = snapshot;
    },
  ),
}));
beforeEach(() => {
  vi.resetModules();
  state.calls = 0;
  state.heapLimit = 2 * 1024 ** 3;
  state.heapBias = undefined;
  state.rejectBoundary = false;
  state.prepare = undefined;
  state.start = undefined;
  state.stop = undefined;
  state.snapshot = undefined;
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for("openclaw.perf.sreHeapBallast"));
  vi.clearAllMocks();
});
it("prepares ballast before measurement and records pressure at both boundaries", async () => {
  await import("../../scripts/perf/sre-heap-ballast-preload.mjs");
  expect(state.calls).toBe(0);
  expect(Reflect.get(globalThis, Symbol.for("openclaw.perf.sreHeapBallast"))).toEqual([]);
  state.prepare!();
  expect(state.snapshot!()).toMatchObject({ startSample: undefined, stopSample: undefined });
  expect(Reflect.get(globalThis, Symbol.for("openclaw.perf.sreHeapBallast"))).toHaveLength(1);
  state.start!();
  expect(Reflect.get(globalThis, Symbol.for("openclaw.perf.sreHeapBallast"))).toHaveLength(1);
  state.stop!();
  const goal = Math.floor(state.heapLimit * 0.8);
  expect(state.snapshot!()).toMatchObject({
    goalBytes: goal,
    usedHeapBeforeBytes: 512 * 1024 ** 2,
    usedHeapAfterBytes: goal,
    startSample: { heapSizeLimitBytes: state.heapLimit, usedHeapBytes: goal },
    stopSample: { heapSizeLimitBytes: state.heapLimit, usedHeapBytes: goal },
  });
});
it.for([32, 48, 64])(
  "retains the requested pressure after GC with %s MiB of real ballast",
  async (ballastMiB) => {
    await import("../../scripts/perf/sre-heap-ballast-preload.mjs");
    const inspector = new Session();
    inspector.connect();
    try {
      await inspector.post("HeapProfiler.enable");
      await inspector.post("HeapProfiler.collectGarbage");
      const goal = Math.floor(state.heapLimit * 0.8);
      state.heapBias = goal - ballastMiB * 1024 ** 2 - state.realHeapUsed!();
      state.prepare!();
      await inspector.post("HeapProfiler.collectGarbage");
      const retained = state.realHeapUsed!() + state.heapBias;
      expect(retained).toBeGreaterThanOrEqual(goal - 2 * 1024 ** 2);
      expect(retained).toBeLessThanOrEqual(state.heapLimit - 256 * 1024 ** 2);
      const chunks = Reflect.get(
        globalThis,
        Symbol.for("openclaw.perf.sreHeapBallast"),
      ) as number[][];
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.every((chunk) => chunk[0] === 0.5 && chunk.at(-1) === 0.5)).toBe(true);
    } finally {
      inspector.disconnect();
    }
  },
);
it("refuses allocation before touching the heap when containment is unverified", async () => {
  await import("../../scripts/perf/sre-heap-ballast-preload.mjs");
  state.rejectBoundary = true;
  expect(() => state.prepare!()).toThrow("unverified boundary");
  expect(state.calls).toBe(0);
  expect(Reflect.get(globalThis, Symbol.for("openclaw.perf.sreHeapBallast"))).toEqual([]);
});
it("retains the young-generation reserve requirement", async () => {
  await import("../../scripts/perf/sre-heap-ballast-preload.mjs");
  state.heapLimit = 1024 ** 3;
  expect(() => state.prepare!()).toThrow("young-generation reserve");
  expect(Reflect.get(globalThis, Symbol.for("openclaw.perf.sreHeapBallast"))).toEqual([]);
});
