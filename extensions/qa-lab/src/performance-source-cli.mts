import path from "node:path";
import { parseArgs } from "node:util";
import { runQaSourcePerformance } from "./performance-source.js";

const { values } = parseArgs({
  options: {
    "target-root": { type: "string" },
    "output-dir": { type: "string" },
    repeat: { type: "string", default: "3" },
    model: { type: "string" },
    help: { type: "boolean", default: false },
  },
  strict: true,
});
if (values.help) {
  process.stdout.write(
    "QA-owned source performance probes\n--target-root <built-source> --output-dir <dir> --repeat <n> --model <mock-model-id>\n",
  );
} else {
  if (!values["target-root"] || !values["output-dir"] || !values.model) {
    throw new Error("--target-root, --output-dir and --model are required");
  }
  const report = await runQaSourcePerformance({
    targetRoot: path.resolve(values["target-root"]),
    outputDir: path.resolve(values["output-dir"]),
    repeat: Number(values.repeat),
    model: values.model,
  });
  process.exitCode = report.status === "fail" ? 1 : 0;
}
