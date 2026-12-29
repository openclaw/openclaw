import { execFileSync } from "node:child_process";

function allocatedBytes(graph: string): bigint {
  const report = execFileSync("/usr/bin/heap", ["--noContent", graph], {
    encoding: "utf8",
    maxBuffer: Infinity,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const bytes = /^All zones: \d+ nodes \((\d+) bytes\)$/m.exec(report)?.[1];
  if (bytes === undefined) {
    throw new Error(`Missing allocated heap total in ${graph}`);
  }
  return BigInt(bytes);
}

function formatMiB(bytes: bigint): string {
  const mebibytes = Number(bytes) / 2 ** 20;
  // For binary floats, .25 and .75 are the only exact ties at one decimal.
  // toFixed rounds both up. The released checker's half-even format rounds .25 down.
  return mebibytes % 1 === 0.25 ? `${Math.trunc(mebibytes)}.2` : mebibytes.toFixed(1);
}

try {
  const [startGraph, endGraph, ...extra] = process.argv.slice(2);
  if (startGraph === undefined || endGraph === undefined || extra.length > 0) {
    throw new Error("Usage: check-macos-welcome-heap.mts start.memgraph end.memgraph");
  }
  const start = allocatedBytes(startGraph);
  const end = allocatedBytes(endGraph);
  console.log(`Allocated heap: ${formatMiB(start)} → ${formatMiB(end)} MiB`);
  if (end >= 2n * start) {
    throw new Error("The idle Welcome process doubled its allocated heap.");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
