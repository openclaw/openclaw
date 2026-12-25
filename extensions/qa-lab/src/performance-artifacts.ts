import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

// Node's trace buffer holds 65,536 events and can write out of bounds when threads race to fill it.
// The broad `node` category fills it several times per CLI turn, so select low-volume categories.
const QA_PERFORMANCE_TRACE_CATEGORIES = [
  "v8",
  "node.bootstrap",
  "node.module_timer",
  "node.perf",
  "node.promises",
].join(",");

export function qaPerformanceTraceArgs(directory: string): string[] {
  return [
    "--trace-events-enabled",
    "--trace-event-categories",
    QA_PERFORMANCE_TRACE_CATEGORIES,
    "--trace-event-file-pattern",
    path.join(directory, "trace-${pid}.json"),
  ];
}

export async function compressQaPerformanceTraces(directory: string) {
  for (const name of await fs.readdir(directory)) {
    if (!/^trace-\d+\.json$/u.test(name)) {
      continue;
    }
    const source = path.join(directory, name);
    const compressed = `${source}.gz`;
    await pipeline(
      createReadStream(source),
      createGzip({ level: 9 }),
      createWriteStream(`${compressed}.partial`, { flags: "wx", mode: 0o600 }),
    );
    await fs.rename(`${compressed}.partial`, compressed);
    await fs.rm(source);
  }
}
