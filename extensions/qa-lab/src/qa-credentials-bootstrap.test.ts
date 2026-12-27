import { expect, it, vi } from "vitest";
import { runQaConvexLookup, type QaConvexCommandExecutor } from "./qa-credentials-bootstrap.js";

it.each([
  [undefined, 15_000],
  ['{"plugin.qa-lab.credential-cli-lookup":200}', 200],
  ['{"plugin.qa-lab.credential-cli-lookup":45000}', 45_000],
  ["broken", 15_000],
  ['{"plugin.qa-lab.credential-cli-lookup":0}', 15_000],
] as const)("uses the standalone lookup deadline from %s", async (setting, timeoutMs) => {
  const execute = vi.fn<QaConvexCommandExecutor>().mockResolvedValue({
    status: 0,
    stdout: "fixture",
    stderr: "",
  });
  const cwd = import.meta.dirname;
  const options = {
    cwd,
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
