import path from "node:path";

export async function activateBenchmarkBaseline(directory: string | undefined) {
  if (!directory) {
    return;
  }
  process.env.OPENCLAW_BENCH_BASELINE_DIR = path.resolve(directory);
  await import("../perf/worker-retained-heap-preload.ts");
}
