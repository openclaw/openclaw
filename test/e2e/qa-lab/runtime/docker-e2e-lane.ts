import { spawnSync } from "node:child_process";
import { dockerLaneName, readQaScenarioById } from "../../../../extensions/qa-lab/test-api.js";

const scenarioId = process.env.OPENCLAW_QA_SCENARIO_ID;
const lane = scenarioId ? dockerLaneName(readQaScenarioById(scenarioId)) : undefined;
if (!lane) {
  console.error("QA Lab runs this script for a Docker lane scenario (OPENCLAW_QA_SCENARIO_ID)");
  process.exit(1);
}

const result = spawnSync(process.execPath, ["scripts/test-docker-all.mjs"], {
  env: { ...process.env, OPENCLAW_DOCKER_ALL_LANES: lane },
  stdio: "inherit",
});
if (result.error) {
  throw result.error;
}
process.exit(result.status ?? 1);
