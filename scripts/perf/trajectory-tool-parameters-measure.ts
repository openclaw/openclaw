import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { Session } from "node:inspector/promises";
import os from "node:os";
import { GCProfiler } from "node:v8";
import { publishRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import { toTrajectoryToolDefinitions } from "../../src/trajectory/runtime.js";
import { summarizeGcByKind } from "../lib/gc-profile-summary.ts";
import { startCollectedHeapSampling } from "../lib/heap-sampling.ts";

const mode = process.argv[2] ?? "timing";
const iterations = Number(process.argv[3] ?? 1000);
const published = process.argv[4] === "published";
assert(mode === "timing" || mode === "allocation");
assert(Number.isSafeInteger(iterations) && iterations > 0);
assert(global.gc, "Use --expose-gc");
const tools = Array.from({ length: 40 }, (_, tool) => {
  const parameters = {
    type: "object",
    description: `Synthetic tool ${tool}`,
    properties: Object.fromEntries(
      Array.from({ length: 12 }, (_entry, field) => [
        `field${field}`,
        { type: "string", description: `Synthetic field ${field}`, enum: ["first", "second"] },
      ]),
    ),
    required: ["field0"],
    additionalProperties: false,
  };
  return {
    name: `tool-${String(tool).padStart(2, "0")}`,
    parameters: published ? publishRuntimeToolInputSchema(parameters).schema : parameters,
  };
});
const expected = JSON.stringify(tools);
for (let iteration = 0; iteration < 100; iteration++) {
  assert.equal(JSON.stringify(toTrajectoryToolDefinitions(tools)), expected);
}
global.gc();
const inspector = new Session();
if (mode === "allocation") {
  await startCollectedHeapSampling(inspector, 32768);
}
const gc = new GCProfiler();
gc.start();
const loadBefore = os.loadavg();
const cpuBefore = process.threadCpuUsage();
const started = performance.now();
let result: ReturnType<typeof toTrajectoryToolDefinitions> = [];
for (let iteration = 0; iteration < iterations; iteration++) {
  result = toTrajectoryToolDefinitions(tools);
}
const elapsedMs = performance.now() - started;
const cpu = process.threadCpuUsage(cpuBefore);
const collections = gc.stop()?.statistics ?? [];
let sampledBytes: number | undefined;
let samples: number | undefined;
if (mode === "allocation") {
  const { profile } = await inspector.post("HeapProfiler.stopSampling");
  sampledBytes = profile.samples.reduce((sum, sample) => sum + sample.size, 0);
  samples = profile.samples.length;
  inspector.disconnect();
}
assert.equal(JSON.stringify(result), expected);
console.log(
  JSON.stringify({
    mode,
    published,
    iterations,
    tools: tools.length,
    node: process.version,
    elapsedMs,
    mainThreadCpuMs: (cpu.user + cpu.system) / 1000,
    sampledBytes,
    samples,
    gc: summarizeGcByKind(collections),
    loadBefore,
    loadAfter: os.loadavg(),
    memory: process.memoryUsage(),
    payloadSha256: hash("sha256", JSON.stringify(result)),
  }),
);
