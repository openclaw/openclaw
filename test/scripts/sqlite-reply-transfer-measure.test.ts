import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";

it("measures current worker reply transfers without a source-comment delimiter", () => {
  const result = spawnSync(
    resolveTestNodeExecPath(),
    [
      "scripts/perf/sqlite-reply-transfer-measure.mjs",
      process.cwd(),
      "--shape",
      "1024",
      "--operations",
      "1",
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    protocol: "sqlite-reply-transfer-v2",
    mode: "untraced",
    size: 1024,
    count: 1,
  });
});
