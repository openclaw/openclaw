import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runQaScenarioCommandLifecycle } from "../../extensions/qa-lab/test-api.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function runSuiteWithScript(root: string, scenarioId: string, script: string) {
  const runner = path.join(root, "run-live-suite.mts");
  writeFileSync(
    runner,
    `import { readQaScenarioById } from ${JSON.stringify(path.resolve("extensions/qa-lab/test-api.ts"))};
import { resolveLiveSuiteOptions, runLiveSuite } from ${JSON.stringify(path.resolve("test/e2e/qa-lab/runtime/live-suite.ts"))};
const scenario = readQaScenarioById(${JSON.stringify(scenarioId)});
const options = { ...resolveLiveSuiteOptions(scenario), packageScript: undefined, requiredCredentials: [], shard: undefined };
process.exitCode = await runLiveSuite(
  { ...options, artifactBase: ${JSON.stringify(path.join(root, "evidence"))}, script: ${JSON.stringify(script)} },
  scenario,
);
`,
  );
  return runQaScenarioCommandLifecycle({
    command: process.execPath,
    args: ["--import", "tsx", runner],
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 25_000,
  });
}

it.skipIf(process.platform === "win32")(
  "lets a timed-out live script finish its own cleanup",
  async () => {
    const root = tempDirs.make("live-suite-cleanup-");
    const started = path.join(root, "started");
    const cleaned = path.join(root, "cleaned");
    const script = path.join(root, "owned-cleanup.sh");
    writeFileSync(
      script,
      `#!/usr/bin/env bash
set -euo pipefail
cleanup() {
  trap '' INT TERM
  sleep 4
  echo "cleanup finished"
  printf done > "${cleaned}"
}
trap cleanup EXIT
trap 'exit 143' TERM
printf ready > "${started}"
sleep 60 &
wait $!
`,
    );
    const result = await runSuiteWithScript(root, "live-cache", script);
    expect(existsSync(started), result.stderr).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.failureMessage).toContain("timed out");
    expect(existsSync(cleaned), result.failureMessage).toBe(true);
    expect(readFileSync(path.join(root, "evidence/qa-evidence.json"), "utf8")).toContain(
      '"status": "fail"',
    );
  },
  90_000,
);

it.skipIf(process.platform === "win32")(
  "tells the runner which live suite it serves",
  async () => {
    const root = tempDirs.make("live-suite-id-");
    const received = path.join(root, "received");
    const script = path.join(root, "record-suite.sh");
    writeFileSync(script, `printf %s "$OPENCLAW_LIVE_SUITE_ID" > "${received}"\n`);
    const suite = "native-live-src-gateway-profiles-openai";
    const result = await runSuiteWithScript(root, suite, script);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(readFileSync(received, "utf8")).toBe(suite);
  },
  60_000,
);
