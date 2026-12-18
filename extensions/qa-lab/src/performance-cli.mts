import path from "node:path";
import { parseArgs } from "node:util";
import { runQaPerformanceBenchmark } from "./performance-benchmark.mts";
import { QA_PERFORMANCE_LANES, QA_PERFORMANCE_BENCHMARK_LANES } from "./performance-lanes.mts";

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
  await runQaPerformanceBenchmark(benchmarkLane, nativeArgs);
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
  if (values.lane === "source") {
    if (!values.model) {
      throw new Error("source lane requires an explicit --model");
    }
    const { runQaSourcePerformance } = await import("./performance-source.js");
    const report = await runQaSourcePerformance({
      targetRoot: path.resolve(values["target-root"]),
      outputDir: path.resolve(values["output-dir"]),
      repeat,
      model: values.model,
    });
    process.exitCode = report.status === "pass" ? 0 : 1;
  } else if (runtimeLane) {
    const { QA_PERFORMANCE_PROFILES } = await import("./performance-contract.js");
    const profile = QA_PERFORMANCE_PROFILES.find((candidate) => candidate === values.profile);
    if (!profile) {
      throw new Error("unknown performance profile");
    }
    const { runQaPerformance } = await import("./performance-runner.js");
    const report = await runQaPerformance({
      targetRoot: path.resolve(values["target-root"]),
      outputDir: path.resolve(values["output-dir"]),
      profile,
      lane: runtimeLane,
      repeat,
      gate: values.gate,
      model: values.model,
    });
    process.stdout.write(
      `QA performance ${report.status}: ${path.join(values["output-dir"], "qa-performance.json")}\n`,
    );
    process.exitCode = report.status === "pass" ? 0 : 1;
  }
}
