import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";

it("measures the current provider prompt scanner without a source-comment delimiter", () => {
  const result = spawnSync(
    resolveTestNodeExecPath(),
    [
      "--expose-gc",
      "scripts/perf/provider-prompt-worker-bytes-measure.mjs",
      "src/agents/embedded-agent-runner/provider-prompt-state.ts",
      "timing",
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const measurement = JSON.parse(result.stdout);
  expect(measurement).toMatchObject({ mode: "timing", iterations: 3000 });
  expect(measurement.inputBytes).toBeGreaterThan(0);
});
