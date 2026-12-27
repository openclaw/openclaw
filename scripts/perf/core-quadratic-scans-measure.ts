import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import { PerformanceObserver } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createPluginManifestRecordFixture } from "../../src/plugins/plugin-metadata.test-support.js";
import { startCollectedHeapSampling, sumHeapSamples } from "../lib/heap-sampling.ts";
import { createPerfSourceLoader } from "../lib/perf-source-loader.ts";

const { values } = parseArgs({
  options: {
    workload: { type: "string", default: "plugins" },
    mode: { type: "string", default: "timing" },
    iterations: { type: "string", default: "2000" },
    owner: { type: "string" },
  },
});
const iterations = Number(values.iterations);
assert(values.workload === "plugins");
assert(values.mode === "timing" || values.mode === "allocation");
assert(Number.isSafeInteger(iterations) && iterations > 0);
assert(global.gc, "Run with --expose-gc");
const ownerUrl = new URL("../../src/config/channel-config-metadata.ts", import.meta.url);
const source = readFileSync(values.owner ?? ownerUrl, "utf8");
const sourceLoader = createPerfSourceLoader(ownerUrl, source);
const hooks = registerHooks({
  load: sourceLoader.load,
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
assert(sourceLoader.loaded, "The selected owner must be loaded");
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
  allocatedBytes = sumHeapSamples(await inspector.post("HeapProfiler.stopSampling"));
  inspector.disconnect();
}
console.log(
  JSON.stringify({
    workload: values.workload,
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
