import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";

it("measures current channel admission without a source-comment delimiter", () => {
  const result = spawnSync(
    resolveTestNodeExecPath(),
    [
      "--expose-gc",
      "scripts/perf/channel-run-admission-measure.mjs",
      "src/auto-reply/reply/channel-run-admission.ts",
      "timing",
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    mode: "timing",
    operations: 5000,
    freezesPerTwoAdmissions: 0,
  });
});
