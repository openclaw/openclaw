import { readQaScenarioById } from "../../extensions/qa-lab/test-api.js";
import { parseLiveSuiteOptions } from "../e2e/qa-lab/runtime/live-suite.ts";

export function liveSuiteOptions(scenarioId: string) {
  const { execution } = readQaScenarioById(scenarioId);
  if (execution.kind !== "script") {
    throw new Error(`${scenarioId} is not a script scenario`);
  }
  return parseLiveSuiteOptions(
    (execution.args ?? []).map((arg) => arg.replace("${outputDir}", "/tmp/live")),
    {},
  );
}
