// Owner microbench; does not measure Gateway/RPC or storage latency.
// node --expose-gc --import ./scripts/tsx.mjs scripts/perf/core-quadratic-scans-measure.ts
//   --mode timing|allocation --iterations 2000 [--owner saved-base.ts]
// Alternate base/candidate order.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { loadavg } from "node:os";
import { PerformanceObserver } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createPluginManifestRecordFixture } from "../../src/plugins/plugin-metadata.test-support.js";
import { startCollectedHeapSampling } from "../lib/heap-sampling.ts";

const { values } = parseArgs({
  options: {
    mode: { type: "string", default: "timing" },
    iterations: { type: "string", default: "2000" },
    owner: { type: "string" },
  },
});
const iterations = Number(values.iterations);
assert(values.mode === "timing" || values.mode === "allocation");
assert(Number.isSafeInteger(iterations) && iterations > 0);
assert(global.gc, "Run with --expose-gc");
const ownerUrl = new URL("../../src/config/channel-config-metadata.ts", import.meta.url);
const source = readFileSync(values.owner ?? ownerUrl, "utf8");
let loaded = false;
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url !== ownerUrl.href) {
      return nextLoad(url, context);
    }
    loaded = true;
    return { format: "module", source: stripTypeScriptTypes(source), shortCircuit: true };
  },
});

const { collectPluginSchemaMetadataCore } =
  await import("../../src/config/channel-config-metadata.js");
const registry = {
  diagnostics: [],
  plugins: Array.from({ length: 40 }, (_, index) =>
    createPluginManifestRecordFixture({
      id: `synthetic-${String(index).padStart(2, "0")}`,
      providerRequest: {
        providers: { [`provider-${index}`]: { family: "synthetic" } },
      },
    }),
  ),
};
const run = async (count: number) => {
  let result;
  for (let index = 0; index < count; index++) {
    result = collectPluginSchemaMetadataCore(registry);
  }
  assert(result);
  assert.equal(result.length, 40);
  assert.equal(result[39]?.providerRequest?.providers?.["provider-39"]?.family, "synthetic");
};
hooks.deregister();
assert(loaded, "The selected owner must be loaded");
await run(100);
global.gc();
await nextTurn();
const gcDurations: number[] = [];
const observer = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    gcDurations.push(entry.duration);
  }
});
const inspector = new Session();
if (values.mode === "allocation") {
  await startCollectedHeapSampling(inspector, 4096);
} else {
  observer.observe({ entryTypes: ["gc"] });
}
const hostLoad = loadavg();
const memoryBefore = process.memoryUsage();
const cpu = process.threadCpuUsage();
const start = performance.now();
await run(iterations);
const wallMs = performance.now() - start;
const used = process.threadCpuUsage(cpu);
const memoryAfter = process.memoryUsage();
await nextTurn();
await nextTurn();
observer.disconnect();
let allocatedBytes: number | undefined;
if (values.mode === "allocation") {
  const { profile } = await inspector.post("HeapProfiler.stopSampling");
  allocatedBytes = profile.samples.reduce((total, sample) => total + sample.size, 0);
  inspector.disconnect();
}
console.log(
  JSON.stringify({
    workload: "plugins",
    mode: values.mode,
    ownerSha256: createHash("sha256").update(source).digest("hex"),
    iterations,
    plugins: 40,
    hostLoad,
    node: process.version,
    wallMs,
    cpuMs: (used.user + used.system) / 1000,
    allocatedBytes,
    bytesPerCall: allocatedBytes === undefined ? undefined : allocatedBytes / iterations,
    gc: {
      count: gcDurations.length,
      totalMs: gcDurations.reduce((total, duration) => total + duration, 0),
      maxMs: Math.max(0, ...gcDurations),
    },
    memoryBefore,
    memoryAfter,
  }),
);
