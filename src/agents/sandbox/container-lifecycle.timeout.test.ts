import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DOCKER_SANDBOX_ENGINE } from "./container-engine.js";
import { removeSandboxContainerRuntime } from "./container-lifecycle.js";
import { acquireSandboxRuntimeUse, withSandboxRuntimePrune } from "./registry-lifecycle.js";
import { useSandboxRegistryState } from "./registry.test-support.js";

const fixture = useSandboxRegistryState("container-remove-timeout-");
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.skipIf(process.platform === "win32").each([
  { configured: undefined, expected: 120_000, explicit: false },
  { configured: 5_000, expected: 5_000, explicit: false },
  { configured: 180_000, expected: 180_000, explicit: false },
  { configured: 0, expected: 120_000, explicit: false },
  { configured: 5_000, expected: 5_000, explicit: true },
])(
  "ends a hanging removal and releases the waiting turn with setting $configured and explicit signal $explicit",
  async ({ configured, expected, explicit }) => {
    const pidFile = path.join(fixture.root, "pid");
    const docker = path.join(fixture.root, "docker");
    writeFileSync(
      docker,
      `#!/bin/sh\necho $$ > "${pidFile}.tmp"; mv "${pidFile}.tmp" "${pidFile}"\nexec sleep 600\n`,
    );
    chmodSync(docker, 0o755);
    vi.stubEnv("PATH", `${fixture.root}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "sandbox.runtime-removal": configured }));
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);

    const removal = withSandboxRuntimePrune(
      { sessionKey: "agent:main:main", workspaceDir: fixture.root },
      () =>
        removeSandboxContainerRuntime(
          DOCKER_SANDBOX_ENGINE,
          "sandbox",
          explicit ? { id: "sandbox", assertCurrent() {}, signal: limit.signal } : undefined,
        ),
    );
    const settled = expect(removal).rejects.toThrow(
      explicit ? "Aborted" : "Docker did not answer in time while removing sandbox",
    );
    const turn = acquireSandboxRuntimeUse({ scopeKey: "agent:main:main" });
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), 10_000);
    const pid = Number(readFileSync(pidFile, "utf8"));
    limit.abort();

    await settled;
    (await turn)[Symbol.dispose]();
    expect(() => process.kill(pid, 0)).toThrow();
    if (explicit) {
      expect(timeout).not.toHaveBeenCalledWith(expected);
    } else {
      expect(timeout).toHaveBeenCalledWith(expected);
    }
  },
);
