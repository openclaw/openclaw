import { getHeapStatistics } from "node:v8";
import { isMainThread } from "node:worker_threads";
import { installPreloadEvidence } from "./sre-preload-evidence.mjs";
import { requireDedicatedHeapBoundary } from "./team-shape-heap-containment.ts";

const CHUNK_ELEMENTS = 128 * 1024;
const PREPARATION_GRANULARITY_BYTES = 64 * 1024;
const YOUNG_RESERVE_BYTES = 256 * 1024 * 1024;
if (isMainThread) {
  const chunks = [];
  globalThis[Symbol.for("openclaw.perf.sreHeapBallast")] = chunks;
  let effect;
  const sample = () => {
    const heap = getHeapStatistics();
    return {
      at: Date.now(),
      heapSizeLimitBytes: heap.heap_size_limit,
      usedHeapBytes: heap.used_heap_size,
    };
  };
  let startSample;
  let stopSample;
  installPreloadEvidence(
    "heap-limit",
    new URL(import.meta.url),
    () => {
      startSample = sample();
    },
    () => {
      stopSample = sample();
    },
    () => ({ ...effect, startSample, stopSample }),
    () => {
      requireDedicatedHeapBoundary();
      const before = getHeapStatistics();
      const goalBytes = Math.floor(before.heap_size_limit * 0.8);
      if (goalBytes > before.heap_size_limit - YOUNG_RESERVE_BYTES) {
        throw new Error(
          "heap-limit needs a larger V8 heap to reach 80% while preserving the young-generation reserve",
        );
      }
      let usedHeapBytes = before.used_heap_size;
      while (usedHeapBytes + PREPARATION_GRANULARITY_BYTES < goalBytes) {
        const elements = Math.min(CHUNK_ELEMENTS, Math.floor((goalBytes - usedHeapBytes) / 16));
        const chunk = [0.5];
        chunk.length = elements;
        chunk.fill(0.5);
        chunks.push(chunk);
        usedHeapBytes = getHeapStatistics().used_heap_size;
      }
      const after = getHeapStatistics();
      if (
        after.used_heap_size < goalBytes - 2 * 1024 ** 2 ||
        after.used_heap_size / after.heap_size_limit < 0.79
      ) {
        throw new Error("heap-limit did not reach the requested pressure");
      }
      effect = {
        goalBytes,
        heapSizeLimitBytes: after.heap_size_limit,
        usedHeapBeforeBytes: before.used_heap_size,
        usedHeapAfterBytes: after.used_heap_size,
      };
      console.log(`SRE_HEAP_BALLAST ${JSON.stringify(effect)}`);
    },
  );
}
