import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { QaPerformanceBenchmarkLane } from "./performance-lanes.mts";

export async function runQaPerformanceBenchmark(lane: QaPerformanceBenchmarkLane, args: string[]) {
  const gateway = lane === "gateway-concurrency" || lane === "gateway-memory-caps";
  const harnessRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const entry = pathToFileURL(
    path.join(
      harnessRoot,
      "scripts/lib",
      gateway ? "qa-performance-gateway.ts" : "qa-performance-tooling.mts",
    ),
  );
  const child = spawn(
    process.execPath,
    [
      ...process.execArgv,
      "--input-type=module",
      "--eval",
      gateway
        ? "const {runQaGatewayBenchmark} = await import(process.argv[1]); await runQaGatewayBenchmark(process.argv.slice(3), process.argv[2] === 'gateway-memory-caps');"
        : "const {runQaToolingBenchmark} = await import(process.argv[1]); await runQaToolingBenchmark(process.argv.slice(2));",
      entry.href,
      ...(gateway ? [lane] : ["--lane", lane]),
      ...args,
    ],
    { stdio: "inherit" },
  );
  const interrupt = () => child.kill("SIGINT");
  const terminate = () => child.kill("SIGTERM");
  const hangup = () => child.kill("SIGHUP");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  process.on("SIGHUP", hangup);
  try {
    const [code] = await once(child, "exit");
    process.exitCode = typeof code === "number" ? code : 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.off("SIGHUP", hangup);
  }
}
