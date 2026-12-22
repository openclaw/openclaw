import { readQaScenarioById } from "../../extensions/qa-lab/test-api.js";
import { resolveLiveSuiteOptions } from "../e2e/qa-lab/runtime/live-suite.ts";

export function liveSuiteOptions(scenarioId: string, env: NodeJS.ProcessEnv = {}) {
  return resolveLiveSuiteOptions(readQaScenarioById(scenarioId), env);
}
