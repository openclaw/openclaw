import { spawnSync } from "node:child_process";

const [flag, lane] = process.argv.slice(2);
if (flag !== "--lane" || !lane) {
  console.error(
    "Usage: node --import tsx test/e2e/qa-lab/runtime/docker-e2e-lane.ts --lane <name>",
  );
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
