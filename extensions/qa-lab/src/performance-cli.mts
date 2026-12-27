import path from "node:path";
import { parseArgs } from "node:util";
import { QA_PERFORMANCE_LANES, QA_PERFORMANCE_PROFILES } from "./performance-contract.js";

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
  const profile = QA_PERFORMANCE_PROFILES.find((candidate) => candidate === values.profile);
  if (!profile) {
    throw new Error("unknown performance profile");
  }
  const lane = QA_PERFORMANCE_LANES.find((candidate) => candidate === values.lane);
  if (!lane) {
    throw new Error("unknown performance lane");
  }
  const repeat = Number(values.repeat);
  if (!Number.isSafeInteger(repeat) || repeat < 1 || repeat > 100) {
    throw new Error("--repeat must be an integer from 1 to 100");
  }
  if (lane === "live-openai-candidate" && !values.model) {
    throw new Error("live lane requires an explicit --model");
  }
  const { runQaPerformance } = await import("./performance-runner.js");
  const report = await runQaPerformance({
    targetRoot: path.resolve(values["target-root"]),
    outputDir: path.resolve(values["output-dir"]),
    profile,
    lane,
    repeat,
    gate: values.gate,
    model: values.model,
  });
  process.stdout.write(
    `QA performance ${report.status}: ${path.join(values["output-dir"], "qa-performance.json")}\n`,
  );
  process.exitCode = report.status === "pass" ? 0 : 1;
}
