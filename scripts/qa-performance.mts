import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  QA_PERFORMANCE_LANES,
  QA_PERFORMANCE_BENCHMARK_LANES,
} from "../extensions/qa-lab/src/performance-lanes.mts";

const argv = process.argv.slice(2);
const separator = argv.indexOf("--");
const nativeArgs = separator < 0 ? [] : argv.slice(separator + 1);
const { values, tokens } = parseArgs({
  tokens: true,
  args: separator < 0 ? argv : argv.slice(0, separator),
  options: {
    "target-root": { type: "string" },
    "output-dir": { type: "string" },
    profile: { type: "string", default: "smoke" },
    repeat: { type: "string" },
    lane: { type: "string", default: "mock-provider" },
    gate: { type: "boolean", default: false },
    model: { type: "string" },
    help: { type: "boolean", default: false },
  },
  strict: true,
});
const benchmarkLane = QA_PERFORMANCE_BENCHMARK_LANES.find((lane) => lane === values.lane);
const runtimeLane = QA_PERFORMANCE_LANES.find((lane) => lane === values.lane);
if (!values.help && !benchmarkLane && !runtimeLane && values.lane !== "source") {
  throw new Error("unknown performance lane");
}
if (values.help) {
  process.stdout.write(
    `QA-owned performance lanes\n--lane ${[...QA_PERFORMANCE_LANES, "source", ...QA_PERFORMANCE_BENCHMARK_LANES].join("|")}\nBenchmark-specific arguments follow --.\nRuntime: --lane <runtime-lane> --target-root <built-source> --output-dir <dir> [--profile smoke|diagnostic|soak|release] [--repeat <n>] [--gate] [--model <provider/model>]\nSource: --lane source --target-root <built-source> --output-dir <dir> --model <provider/model> [--repeat <n>]\nGateway workloads use isolated QA-owned processes and state; no native service is installed.\n`,
  );
} else if (benchmarkLane) {
  const runtimeOption = tokens.find((token) => token.kind === "option" && token.name !== "lane");
  if (runtimeOption?.kind === "option") {
    throw new Error(
      `--${runtimeOption.name} applies only to runtime/source lanes; pass native workload arguments after --`,
    );
  }
  if (benchmarkLane === "gateway-concurrency" || benchmarkLane === "gateway-memory-caps") {
    const { runQaGatewayBenchmark } = await import("./lib/qa-performance-gateway.ts");
    await runQaGatewayBenchmark(nativeArgs, benchmarkLane === "gateway-memory-caps");
  } else {
    const { runQaToolingBenchmark } = await import("./lib/qa-performance-tooling.mts");
    await runQaToolingBenchmark(["--lane", benchmarkLane, ...nativeArgs]);
  }
} else {
  if (values.lane === "source") {
    const unsupported = tokens.find(
      (token) => token.kind === "option" && (token.name === "profile" || token.name === "gate"),
    );
    if (unsupported?.kind === "option") {
      throw new Error(
        `source lane does not accept --${unsupported.name}; source comparisons remain advisory`,
      );
    }
  }
  if (nativeArgs.length > 0) {
    throw new Error("arguments after -- require a benchmark lane");
  }
  if (!values["target-root"] || !values["output-dir"]) {
    throw new Error("--target-root and --output-dir are required");
  }
  const repeat = Number(values.repeat ?? (values.lane === "source" ? "3" : "1"));
  if (!Number.isSafeInteger(repeat) || repeat < 1 || repeat > 100) {
    throw new Error("--repeat must be an integer from 1 to 100");
  }
  if (runtimeLane === "live-openai-candidate" && !values.model) {
    throw new Error("live lane requires an explicit --model");
  }
  if (values.lane === "source" && !values.model) {
    throw new Error("source lane requires an explicit --model");
  }
  const { runQaTestFileScenarios } =
    await import("../extensions/qa-lab/src/test-file-scenario-runner.js");
  const { QA_PERFORMANCE_PROFILES } =
    await import("../extensions/qa-lab/src/performance-contract.js");
  const profile = QA_PERFORMANCE_PROFILES.find((candidate) => candidate === values.profile);
  if (!profile) {
    throw new Error("unknown performance profile");
  }
  const harnessRoot = fileURLToPath(new URL("../", import.meta.url));
  const outputDir = path.resolve(values["output-dir"]);
  const targetRoot = path.resolve(values["target-root"]);
  const lane = values.lane;
  const { results, evidencePath } = await runQaTestFileScenarios({
    repoRoot: harnessRoot,
    trustedCheckout: true,
    artifactRoot: outputDir,
    outputDir: path.join(outputDir, "qa-run"),
    providerMode: lane === "live-openai-candidate" ? "live-frontier" : "mock-openai",
    primaryModel: values.model ?? "",
    commandTimeoutMs: 6 * 60 * 60_000,
    shutdownGraceMs: 120_000,
    onCommandOutput: (stream, chunk) => process[stream].write(chunk),
    scenarios: [
      {
        id: `performance-${lane}`,
        title: `QA performance ${lane}`,
        surface: "performance",
        objective: "Run the selected performance workload against the requested candidate",
        successCriteria: ["Selected measurements and cleanup satisfy their existing policy"],
        sourcePath: "qa/performance-contract.md",
        execution: {
          kind: "script",
          path: "scripts/qa-performance-producer.mts",
          args: [
            lane,
            targetRoot,
            outputDir,
            String(repeat),
            profile,
            String(values.gate),
            values.model ?? "",
            "${outputDir}",
          ],
        },
      },
    ],
  });
  const passed = results.every((result) => result.status === "pass");
  const advisoryUnsupported =
    lane === "source" && results.every((result) => result.status === "blocked");
  const status = passed ? "pass" : advisoryUnsupported ? "unsupported (advisory)" : "fail";
  process.stdout.write(`QA performance ${status}: ${evidencePath}\n`);
  process.exitCode = passed || advisoryUnsupported ? 0 : 1;
}
