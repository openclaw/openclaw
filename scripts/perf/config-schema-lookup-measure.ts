import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import { buildConfigSchemaCore, lookupConfigSchema } from "../../src/config/schema.js";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";

const schema = buildConfigSchemaCore();
function lookup() {
  const root = lookupConfigSchema(schema, ".");
  assert(root, "Expected a root schema for the lookup benchmark");
  assert(root.children.some((child) => child.path === "gateway"));
  return root;
}

assert(global.gc, "Run with --expose-gc");
const started = performance.now();
const first = lookup();
const coldMs = performance.now() - started;
assert.deepEqual(lookup(), first);
global.gc();
const iterations = 5;
const cpuStart = process.cpuUsage();
const start = performance.now();
for (let i = 0; i < iterations; i++) {
  lookup();
}
const elapsed = performance.now() - start;
const cpu = process.cpuUsage(cpuStart);
const session = new Session();
await startCollectedHeapSampling(session, 16384);
lookup();
const { profile } = await session.post("HeapProfiler.stopSampling");
session.disconnect();
console.log(
  JSON.stringify({
    hints: Object.keys(schema.uiHints).length,
    children: first.children.length,
    iterations,
    coldMs,
    cpuMsPerLookup: (cpu.user + cpu.system) / 1000 / iterations,
    wallMsPerLookup: elapsed / iterations,
    sampledBytesPerLookup: sumSampledHeapBytes(profile.head),
    hostLoad: loadavg(),
  }),
);
