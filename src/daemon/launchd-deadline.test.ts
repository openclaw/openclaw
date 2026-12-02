await vi.hoisted(() => import("./launchd-ancestry.test-support.js"));
import "./launchd-fs.mocks.test-support.js";
import { expect, it, vi } from "vitest";
import { createGatewayRestartDeadline } from "../cli/daemon-cli/restart-health-deadline.js";
import * as nativeExec from "./exec-file.js";
import { ENV, launchctlSpawnSync } from "./launchd-ancestry.test-support.js";
import {
  createLaunchdEnvWithGatewayPort,
  createTestLaunchAgentPlist,
  launchAgentControlFixture,
} from "./launchd-install.test-support.js";
import { launchAgentNeedsReloadSync } from "./launchd-runtime.js";
import { resolveLaunchAgentPlistPath } from "./launchd-service-files.js";
import { launchdTestState as state } from "./launchd-state.test-support.js";
import { restartLaunchAgent } from "./launchd.js";

it("rejects a hung bootout at the caller's shared deadline without starting recovery", async () => {
  const env = createLaunchdEnvWithGatewayPort("18789");
  state.files.set(
    resolveLaunchAgentPlistPath(env),
    createTestLaunchAgentPlist({
      label: "ai.openclaw.gateway",
      programArguments: ["node", "gateway.js"],
    }),
  );
  const exec = vi.mocked(nativeExec.execFileUtf8).getMockImplementation()!;
  let entered!: () => void;
  const bootout = new Promise<void>((resolve) => {
    entered = resolve;
  });
  vi.spyOn(nativeExec, "execFileUtf8").mockImplementation((command, args, options) => {
    if (args[0] !== "bootout") {
      return exec(command, args, options);
    }
    entered();
    // Simulate the process runner's native timeout for a command that never exits.
    return new Promise((resolve) => {
      if (options?.timeout === undefined) {
        return;
      }
      setTimeout(
        () =>
          resolve({
            code: 1,
            stdout: "",
            stderr: "timed out",
            termination: "timeout",
          }),
        options?.timeout,
      );
    });
  });
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  const deadline = createGatewayRestartDeadline({ timeoutMs: 60_000 });
  const result = restartLaunchAgent(launchAgentControlFixture(env, { deadline }));
  let completed = false;
  void result.then(
    () => {
      completed = true;
    },
    () => {
      completed = true;
    },
  );
  try {
    await Promise.race([
      bootout,
      result.then(() => {
        throw new Error("Restart completed without attempting bootout");
      }),
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(completed).toBe(true);
    await expect(result).rejects.toThrow("timed out");
    expect(state.launchctlCalls.map((call) => call[0])).not.toContain("bootstrap");
  } finally {
    deadline.dispose();
    vi.useRealTimers();
  }
});

it("stops native reload inspection when the job lookup spends the remaining budget", () => {
  const native = launchctlSpawnSync.getMockImplementation()!;
  vi.useFakeTimers({ toFake: ["performance"] });
  try {
    launchctlSpawnSync.mockImplementationOnce((...args: unknown[]) => {
      vi.advanceTimersByTime(100);
      return native(...args);
    });
    launchAgentNeedsReloadSync(ENV, 100);
    expect(launchctlSpawnSync.mock.calls.map(([file]) => file)).toEqual(["launchctl"]);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { caller: "default", timeoutMs: undefined, commandMs: 1_200, reload: true },
  { caller: "longer", timeoutMs: 60_000, commandMs: 1_500, reload: false },
])(
  "shares the original inspection allowance with a $caller caller deadline",
  ({ timeoutMs, commandMs, reload }) => {
    state.files.set(
      resolveLaunchAgentPlistPath(ENV),
      createTestLaunchAgentPlist({
        label: "ai.openclaw.gateway",
        programArguments: ["node", "gateway", "--verbose"],
      }),
    );
    state.printOutput = "program = node\narguments = {\n\tnode\n\tgateway\n}";
    const native = launchctlSpawnSync.getMockImplementation()!;
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      launchctlSpawnSync.mockImplementation(
        (file: string, args: string[], options: { timeout: number }) => {
          vi.advanceTimersByTime(Math.min(commandMs, options.timeout));
          return commandMs > options.timeout ? { status: null } : native(file, args, options);
        },
      );
      expect(launchAgentNeedsReloadSync(ENV, timeoutMs)).toBe(reload);
    } finally {
      vi.useRealTimers();
    }
  },
);
