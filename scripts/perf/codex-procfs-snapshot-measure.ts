import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";

assert.equal(process.platform, "linux");
const [mode = "timing", modulePath] = process.argv.slice(2);
assert(mode === "timing" || mode === "allocation");
const { readCodexAppServerProcessSnapshot } = (await import(
  modulePath
    ? pathToFileURL(resolve(modulePath)).href
    : "../../extensions/codex/src/app-server/transport-process-snapshot.ts"
)) as typeof import("../../extensions/codex/src/app-server/transport-process-snapshot.ts");

async function sample() {
  const cpu = process.cpuUsage();
  const main = process.threadCpuUsage();
  const started = performance.now();
  const rows = await readCodexAppServerProcessSnapshot();
  const wallMs = performance.now() - started;
  const mainCpu = process.threadCpuUsage(main);
  const totalCpu = process.cpuUsage(cpu);
  assert(rows.length > 2_000 && rows.some((row) => row.pid === process.pid));
  return {
    rows: rows.length,
    wallMs,
    mainCpuMs: (mainCpu.user + mainCpu.system) / 1_000,
    totalCpuMs: (totalCpu.user + totalCpu.system) / 1_000,
  };
}

const cold = await sample();
for (let warmup = 0; warmup < 5; warmup++) {
  await sample();
}
const samples = 20;
const hostLoad = loadavg();
if (mode === "timing") {
  const warm = [];
  for (let index = 0; index < samples; index++) {
    warm.push(await sample());
  }
  console.log(JSON.stringify({ cold, warm, hostLoad, node: process.version }));
} else {
  const inspector = new Session();
  await startCollectedHeapSampling(inspector, 8192);
  for (let index = 0; index < samples; index++) {
    await sample();
  }
  const { profile } = await inspector.post("HeapProfiler.stopSampling");
  inspector.disconnect();
  console.log(
    JSON.stringify({
      rows: cold.rows,
      sampledHeapBytesPerSnapshot: sumSampledHeapBytes(profile.head) / samples,
      hostLoad,
      node: process.version,
    }),
  );
}
