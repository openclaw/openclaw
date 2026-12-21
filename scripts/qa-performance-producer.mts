import { QA_PERFORMANCE_PROFILES } from "../extensions/qa-lab/src/performance-contract.js";
import { QA_PERFORMANCE_LANES } from "../extensions/qa-lab/src/performance-lanes.mts";
import { runQaPerformanceProducer } from "../extensions/qa-lab/src/performance-producer.js";

const [laneName, targetRoot, outputDir, repeatText, profileName, gate, model, evidenceDir] =
  process.argv.slice(2);
const lane = [...QA_PERFORMANCE_LANES, "source" as const].find((value) => value === laneName);
const profile = QA_PERFORMANCE_PROFILES.find((value) => value === profileName);
if (!lane || !profile || !targetRoot || !outputDir || !evidenceDir) {
  throw new Error("QA performance producer requires an admitted workload and output directories");
}
const report = await runQaPerformanceProducer({
  lane,
  targetRoot,
  outputDir,
  evidenceDir,
  repeat: Number(repeatText),
  profile,
  gate: gate === "true",
  model: model || undefined,
});
process.exitCode = report.status === "fail" ? 1 : 0;
