import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { execNodeEvalSync } from "../../src/test-utils/node-process.js";

const state = vi.hoisted(() => ({
  calls: 0,
  heapLimit: 2 * 1024 ** 3,
  rejectBoundary: false,
  prepare: undefined as (() => void) | undefined,
  start: undefined as (() => void) | undefined,
  stop: undefined as (() => void) | undefined,
  snapshot: undefined as (() => unknown) | undefined,
}));
vi.mock("node:v8", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:v8")>()),
  getHeapStatistics: vi.fn(() => ({
    heap_size_limit: state.heapLimit,
    used_heap_size: ++state.calls < 2 ? 512 * 1024 ** 2 : Math.floor(state.heapLimit * 0.8),
  })),
}));
vi.mock("node:worker_threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:worker_threads")>()),
  isMainThread: true,
}));
// mock-isolation: bounded allocation tests substitute the boundary; native containment has separate integration coverage.
vi.mock("../../scripts/perf/team-shape-heap-containment.ts", () => ({
  requireDedicatedHeapBoundary: vi.fn(() => {
    expect(state.calls).toBe(0);
    if (state.rejectBoundary) {
      throw new Error("unverified boundary");
    }
  }),
}));
// mock-isolation: capture preload controls without installing process IPC listeners.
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
  { timeout: 20_000 },
  (ballastMiB) => {
    execNodeEvalSync(
      `import assert from "node:assert/strict";
      import { Session } from "node:inspector/promises";
      import { mock } from "node:test";
      import { getHeapStatistics } from "node:v8";
      assert.equal(process.versions.bun, undefined);
      const limit = 2 * 1024 ** 3, goal = Math.floor(limit * 0.8);
      let bias = 0, prepare;
      mock.module("node:v8", { namedExports: { getHeapStatistics: () => ({
        heap_size_limit: limit, used_heap_size: getHeapStatistics().used_heap_size + bias,
      }) }});
      const boundary = ${JSON.stringify(new URL("../../scripts/perf/team-shape-heap-containment.ts", import.meta.url).href)};
      mock.module(boundary, { namedExports: { ...await import(boundary), requireDedicatedHeapBoundary() {} }});
      const evidence = ${JSON.stringify(new URL("../../scripts/perf/sre-preload-evidence.mjs", import.meta.url).href)};
      mock.module(evidence, { namedExports: { ...await import(evidence), installPreloadEvidence(_mode, _source, _start, _stop, _snapshot, callback) { prepare = callback; } }});
      await import(${JSON.stringify(new URL("../../scripts/perf/sre-heap-ballast-preload.mjs", import.meta.url).href)});
      const inspector = new Session();
      inspector.connect();
      try {
        await inspector.post("HeapProfiler.enable");
        await inspector.post("HeapProfiler.collectGarbage");
        bias = goal - ${ballastMiB} * 1024 ** 2 - getHeapStatistics().used_heap_size;
        prepare();
        await inspector.post("HeapProfiler.collectGarbage");
        const retained = getHeapStatistics().used_heap_size + bias;
        assert(retained >= goal - 2 * 1024 ** 2, JSON.stringify({ retained, goal }));
        assert(retained <= limit - 256 * 1024 ** 2);
        const chunks = globalThis[Symbol.for("openclaw.perf.sreHeapBallast")];
        assert(chunks.length > 0);
        assert(chunks.every(chunk => chunk[0] === 0.5 && chunk.at(-1) === 0.5));
      } finally { inspector.disconnect(); }`,
      {
        execArgv: ["--experimental-test-module-mocks"],
        imports: [new URL("../../scripts/tsx.mjs", import.meta.url).href],
        timeout: 15_000,
      },
    );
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
