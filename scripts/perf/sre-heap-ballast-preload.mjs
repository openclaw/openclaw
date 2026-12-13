// Fault mode "heap-limit" for team-shape-stress.ts: pass with --gateway-preload.
// Before the Gateway starts, retain old-space ballast until the main heap holds 80 % of
// its limit, the product's own memory warning ratio (WARNING_RATIO in
// src/logging/diagnostic-memory.ts). Normal work then runs between the warning and
// critical (90 %) lines, which is where the team Gateway was seen. Workers are untouched.
import { getHeapStatistics } from "node:v8";
import { isMainThread } from "node:worker_threads";
import { requireDedicatedHeapBoundary } from "./team-shape-heap-containment.ts";

const BALLAST_RATIO = 0.8;
// 128 Ki doubles per chunk, about 1 MiB each, in large-object space.
const CHUNK_ELEMENTS = 128 * 1024;
const YOUNG_RESERVE_BYTES = 256 * 1024 * 1024;

if (isMainThread) {
  requireDedicatedHeapBoundary();
  const before = getHeapStatistics();
  // heap_size_limit also counts the young generation, which old-space ballast cannot use;
  // keep a fixed reserve so small heaps do not abort before the Gateway starts.
  const goalBytes = Math.min(
    before.heap_size_limit * BALLAST_RATIO,
    before.heap_size_limit - YOUNG_RESERVE_BYTES,
  );
  const chunks = [];
  // Measure after every chunk: estimates overshoot and end in an out-of-memory abort.
  while (getHeapStatistics().used_heap_size + CHUNK_ELEMENTS * 16 < goalBytes) {
    // A JS double array keeps its backing store on the V8 heap (a typed array would not).
    chunks.push(Array(CHUNK_ELEMENTS).fill(0.5));
  }
  // Keep the ballast reachable for the life of the process.
  globalThis[Symbol.for("openclaw.perf.sreHeapBallast")] = chunks;
  const after = getHeapStatistics();
  console.log(
    `SRE_HEAP_BALLAST ${JSON.stringify({
      ratio: BALLAST_RATIO,
      chunks: chunks.length,
      heapSizeLimitBytes: after.heap_size_limit,
      usedHeapBeforeBytes: before.used_heap_size,
      usedHeapAfterBytes: after.used_heap_size,
      usedRatioAfter: Number((after.used_heap_size / after.heap_size_limit).toFixed(3)),
    })}`,
  );
}
