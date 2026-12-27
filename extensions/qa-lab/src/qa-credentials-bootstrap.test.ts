import { expect, it, vi } from "vitest";
import { runQaConvexLookup, type QaConvexCommandExecutor } from "./qa-credentials-bootstrap.js";

it.each([
  [undefined, undefined, 15_000],
  ['{"plugin.qa-lab.credential-cli-lookup":200}', undefined, 200],
  ['{"plugin.qa-lab.credential-cli-lookup":45000}', undefined, 45_000],
  ["broken", undefined, 15_000],
  ['{"plugin.qa-lab.credential-cli-lookup":0}', undefined, 15_000],
  ['{"plugin.qa-lab.credential-cli-lookup":200}', 45_000, 45_000],
] as const)("lookup timeout: env %s, explicit %s", async (setting, budget, timeoutMs) => {
  const execute = vi.fn<QaConvexCommandExecutor>().mockResolvedValue({
    status: 0,
    stdout: "fixture",
    stderr: "",
  });
  const cwd = import.meta.dirname;
  const options = {
    cwd,
    timeoutMs: budget,
    env: { OPENCLAW_TIMEOUTS: setting },
    launcher: { command: "convex", prefix: [], label: "convex" },
  };
  await expect(runQaConvexLookup(["env"], options, execute)).resolves.toBe("fixture");
  expect(execute).toHaveBeenCalledExactlyOnceWith("convex", ["env"], {
    cwd,
    env: { CI: "1", NO_COLOR: "1" },
    signal: undefined,
    timeoutMs,
  });
});
