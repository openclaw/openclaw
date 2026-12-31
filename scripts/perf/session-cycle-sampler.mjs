import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { loadavg } from "node:os";
import { getHeapStatistics } from "node:v8";

export function createSessionSampler({ cycle, iterations, sourceSha256, warmup }) {
  const stat = fs.statSync;
  const realpath = fs.realpathSync.native;
  return async function sample(kind, count) {
    for (let i = 0; i < warmup; i++) {
      await cycle(kind);
    }
    let stats = 0;
    let realpaths = 0;
    if (count) {
      fs.statSync = function (...args) {
        stats++;
        return Reflect.apply(stat, this, args);
      };
      fs.realpathSync.native = function (...args) {
        realpaths++;
        return Reflect.apply(realpath, this, args);
      };
      syncBuiltinESMExports();
    }
    global.gc();
    const allocated = getHeapStatistics().total_allocated_bytes;
    const cpu = process.cpuUsage();
    const thread = process.threadCpuUsage();
    const started = performance.now();
    try {
      for (let i = 0; i < iterations; i++) {
        await cycle(kind);
      }
      const elapsedMs = performance.now() - started;
      const threadCpu = process.threadCpuUsage(thread);
      const processCpu = process.cpuUsage(cpu);
      return {
        kind,
        count,
        iterations,
        sessions: 5000,
        sourceSha256,
        stats: count ? stats : undefined,
        realpaths: count ? realpaths : undefined,
        elapsedMs: elapsedMs / iterations,
        threadUs: (threadCpu.user + threadCpu.system) / iterations,
        processUs: (processCpu.user + processCpu.system) / iterations,
        bytes: (getHeapStatistics().total_allocated_bytes - allocated) / iterations,
        load: loadavg(),
      };
    } finally {
      fs.statSync = stat;
      fs.realpathSync.native = realpath;
      syncBuiltinESMExports();
    }
  };
}
