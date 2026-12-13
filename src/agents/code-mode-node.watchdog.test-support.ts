import assert from "node:assert/strict";
import { readFileSync, readlinkSync, statSync } from "node:fs";
import { mock } from "node:test";
import { GCProfiler, getHeapStatistics, setFlagsFromString } from "node:v8";
import vm from "node:vm";

// The shared thread-watchdog fixture also runs on Bun; only the native-GC probe needs V8 GC.
let collectGarbage: () => void = () => {
  // Inject GC pressure that V8 does not retire first; native OOM uses the normal worker.
  setFlagsFromString("--expose_gc --no-detect-ineffective-gcs-near-heap-limit");
  // Cheap major collections must retire a near-limit worker regardless of GC time share.
  const profilerPrototype: {
    stop: (this: GCProfiler) => ReturnType<GCProfiler["stop"]>;
  } = GCProfiler.prototype;
  const stop = profilerPrototype.stop;
  mock.method(GCProfiler.prototype, "stop", function (this: GCProfiler) {
    const result = stop.call(this);
    for (const entry of result.statistics) {
      entry.cost = 0;
    }
    return result;
  });
  collectGarbage = vm.runInNewContext("gc");
  collectGarbage();
};

// Patch the shared prototype used by the worker's named Script import.
const scriptPrototype: {
  runInContext: (this: vm.Script, ...args: Parameters<vm.Script["runInContext"]>) => unknown;
} = vm.Script.prototype;
const runInContext = scriptPrototype.runInContext;
const prefix = new URL(import.meta.url).searchParams.get("threadTrace");
const trace = prefix && `${prefix}.${readlinkSync("/proc/thread-self").split("/").pop()}`;
mock.method(
  vm.Script.prototype,
  "runInContext",
  function (this: vm.Script, ...args: Parameters<vm.Script["runInContext"]>) {
    args[0].heapStatistics = getHeapStatistics;
    args[0].collectGarbage = collectGarbage;
    // strace writes successful clone calls to the creator TID's file before resuming it.
    const start = trace ? statSync(trace).size : 0;
    const watchdogThreads = () => {
      assert.ok(trace, "thread observation requires a traced evaluator");
      return readFileSync(trace, "utf8")
        .slice(start)
        .split("\n")
        .filter((line) => line.includes("CLONE_THREAD"));
    };
    args[0].watchdogThreads = watchdogThreads;
    try {
      return runInContext.apply(this, args);
    } finally {
      // Controller evaluations may start and join a thread before any guest callback runs.
      if (trace) {
        assert.deepEqual(watchdogThreads(), []);
      }
    }
  },
);
await import("./code-mode-node.worker.js");
