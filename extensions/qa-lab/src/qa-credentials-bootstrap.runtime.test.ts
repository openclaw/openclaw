import path from "node:path";
import { runUtf8CommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, expect, it, vi } from "vitest";
import { commandResult } from "../../test-support/command-result.test-support.js";
import { resolveQaConvexCredentialEnv } from "./qa-credentials-bootstrap.runtime.js";

vi.mock("openclaw/plugin-sdk/process-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/process-runtime")>()),
  runUtf8CommandWithTimeout: vi.fn(),
}));

afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

const key = "plugin.qa-lab.credential-cli-lookup";

it.each([
  [undefined, 2_500, undefined, 2_500],
  [9_000, 2_500, undefined, 2_500],
  [9_000, undefined, undefined, 15_000],
  [9_000, 2_500, 45_000, 45_000],
] as const)(
  "CI lookup: parent %s, launch %s, config %s -> subprocess %s ms",
  async (parentMs, launchMs, configuredMs, expectedMs) => {
    vi.stubEnv("OPENCLAW_TIMEOUTS", parentMs && JSON.stringify({ [key]: parentMs }));
    setRuntimeConfigSnapshot(configuredMs ? { timeouts: { [key]: configuredMs } } : {});
    vi.mocked(runUtf8CommandWithTimeout).mockResolvedValue(commandResult({ stdout: "fixture" }));

    const env = {
      OPENCLAW_TIMEOUTS: launchMs && JSON.stringify({ [key]: launchMs }),
      PATH: "/fixture/bin",
      UNRELATED: "not for the child",
    };
    const result = await resolveQaConvexCredentialEnv(env, {
      cwd: path.resolve(import.meta.dirname, "../../.."),
    });
    expect(result.OPENCLAW_QA_CONVEX_SECRET_CI).toBe("fixture");
    expect(runUtf8CommandWithTimeout).toHaveBeenCalledExactlyOnceWith(
      expect.arrayContaining(["convex", "get", "OPENCLAW_QA_CONVEX_SECRET_CI"]),
      expect.objectContaining({
        timeoutMs: expectedMs,
        baseEnv: { CI: "1", NO_COLOR: "1", PATH: "/fixture/bin" },
        env: {},
      }),
    );
  },
);
