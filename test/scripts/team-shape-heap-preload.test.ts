import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  calls: 0,
  heapLimit: 2 * 1024 ** 3,
  rejectBoundary: false,
  start: undefined as (() => void) | undefined,
  stop: undefined as (() => void) | undefined,
  snapshot: undefined as (() => unknown) | undefined,
}));
vi.mock("node:v8", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:v8")>()),
  getHeapStatistics: vi.fn(() => ({
    heap_size_limit: state.heapLimit,
    used_heap_size: ++state.calls < 3 ? 512 * 1024 ** 2 : Math.floor(state.heapLimit * 0.8),
  })),
}));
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
    (_mode: string, _source: URL, start: () => void, stop: () => void, snapshot: () => unknown) => {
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
  state.rejectBoundary = false;
  state.start = undefined;
  state.stop = undefined;
  state.snapshot = undefined;
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for("openclaw.perf.sreHeapBallast"));
  vi.clearAllMocks();
});
it("allocates only at measurement start and records the same pressure through cutoff", async () => {
  await import("../../scripts/perf/sre-heap-ballast-preload.mjs");
  expect(state.calls).toBe(0);
  expect(Reflect.get(globalThis, Symbol.for("openclaw.perf.sreHeapBallast"))).toEqual([]);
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
it("refuses allocation before touching the heap when containment is unverified", async () => {
  await import("../../scripts/perf/sre-heap-ballast-preload.mjs");
  state.rejectBoundary = true;
  expect(() => state.start!()).toThrow("unverified boundary");
  expect(state.calls).toBe(0);
  expect(Reflect.get(globalThis, Symbol.for("openclaw.perf.sreHeapBallast"))).toEqual([]);
});
it("retains the young-generation reserve requirement", async () => {
  await import("../../scripts/perf/sre-heap-ballast-preload.mjs");
  state.heapLimit = 1024 ** 3;
  expect(() => state.start!()).toThrow("young-generation reserve");
  expect(Reflect.get(globalThis, Symbol.for("openclaw.perf.sreHeapBallast"))).toEqual([]);
});
