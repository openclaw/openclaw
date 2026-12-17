import path from "node:path";
import { parseArgs } from "node:util";
import { QA_PERFORMANCE_LANES, QA_PERFORMANCE_PROFILES } from "./performance-contract.js";
import type { QaPerformanceLane, QaPerformanceProfile } from "./performance-contract.js";

const { values } = parseArgs({
  options: {
    "target-root": { type: "string" },
    "output-dir": { type: "string" },
    profile: { type: "string", default: "smoke" },
    repeat: { type: "string", default: "1" },
    lane: { type: "string", default: "mock-provider" },
    gate: { type: "boolean", default: false },
    model: { type: "string" },
    help: { type: "boolean", default: false },
  },
  strict: true,
});
if (values.help) {
  process.stdout.write(
    "QA-owned performance pack\n--target-root <built-source> --output-dir <dir> --profile smoke|diagnostic|soak|release --repeat <n> --lane mock-provider|mock-deep-profile|live-openai-candidate|gateway-cold-turn-calibration [--gate] [--model <provider/model>]\nGateway workloads use isolated QA-owned processes and state; no native service is installed.\n",
  );
} else {
  if (!values["target-root"] || !values["output-dir"]) {
    throw new Error("--target-root and --output-dir are required");
  }
  if (!QA_PERFORMANCE_PROFILES.includes(values.profile as QaPerformanceProfile)) {
    throw new Error("unknown performance profile");
  }
  if (
    values.lane !== "source" &&
    !QA_PERFORMANCE_LANES.includes(values.lane as QaPerformanceLane)
  ) {
    throw new Error("unknown performance lane");
  }
  const repeat = Number(values.repeat);
  if (!Number.isSafeInteger(repeat) || repeat < 1 || repeat > 100) {
    throw new Error("--repeat must be an integer from 1 to 100");
  }
  if (values.lane === "source") {
    if (!values.model) {
      throw new Error("source lane requires --model");
    }
    const { runQaSourcePerformance } = await import("./performance-source.js");
    const report = await runQaSourcePerformance({
      targetRoot: path.resolve(values["target-root"]),
      outputDir: path.resolve(values["output-dir"]),
      repeat,
      model: values.model,
    });
    process.exitCode = report.status === "fail" ? 1 : 0;
  } else {
    if (values.lane === "live-openai-candidate" && !values.model) {
      throw new Error("live lane requires an explicit --model");
    }
    const { runQaPerformance } = await import("./performance-runner.js");
    const report = await runQaPerformance({
      targetRoot: path.resolve(values["target-root"]),
      outputDir: path.resolve(values["output-dir"]),
      profile: values.profile as QaPerformanceProfile,
      lane: values.lane as QaPerformanceLane,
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
