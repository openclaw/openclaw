import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { formatServiceLabel } from "./runtime-format.js";
import { resolveStartupEntryPath } from "./schtasks-layout.js";
import {
  isScheduledTaskDefinitelyNotRunning,
  isScheduledTaskInstalled,
  readScheduledTaskRuntime,
  waitForFallbackTakeoverRuntime,
  waitForScheduledTaskRunningEvidence,
} from "./schtasks-runtime.js";
import { probeScheduledTaskExists } from "./schtasks-state-probe.js";
import { readGatewayServiceLoadState } from "./service-load-state.js";
import { readGatewayServiceState, resolveGatewayService } from "./service.js";

const spawnSync = vi.hoisted(() => vi.fn());
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: (...args: Parameters<typeof actual.spawnSync>) =>
      path.win32.basename(args[0]).toLowerCase() === "powershell.exe" &&
      args[1]?.includes("-EncodedCommand")
        ? spawnSync(...args)
        : actual.spawnSync(...args),
  };
});

vi.mock("./gateway-service-probe-hosts.js", () => ({
  resolveGatewayServiceProbeHosts: async () => ["127.0.0.1"],
}));

vi.mock("./schtasks-process-snapshot.js", async (original) => ({
  ...(await original<typeof import("./schtasks-process-snapshot.js")>()),
  readWindowsProcessSnapshot: () => [{ ProcessId: 111, CommandLine: "powershell.exe" }],
}));

beforeEach(() => {
  spawnSync.mockReset();
});

describe("scheduled task runtime derivation", () => {
  async function readRuntime() {
    return readScheduledTaskRuntime({
      USERPROFILE: "C:\\Users\\test",
      OPENCLAW_PROFILE: "default",
    });
  }

  it.each([
    [1, 267009, "stopped", "Disabled"],
    [3, 267009, "stopped", "Ready"],
    [4, -2147024891, "unknown", "Running"],
    [2, 0, "unknown", "Queued"],
    [0, 267009, "unknown", "Unknown"],
    [3, "unavailable", "stopped", "Ready"],
    ["3", undefined, "unknown", "Unknown"],
    [5, undefined, "unknown", "Unknown"],
  ])(
    "derives runtime from state %j rather than history %j",
    async (state, result, status, name) => {
      spawnSync.mockReturnValue({
        status: 0,
        stdout: JSON.stringify({
          state,
          enabled: false,
          lastRunResult: result,
          lastRunTime: false,
          taskPath: "OpenClaw Gateway",
          actions: [
            {
              type: 0,
              path: "C:\\node.exe",
              arguments: "C:\\openclaw\\entry.js gateway --port 18789",
              workingDirectory: "",
            },
          ],
        }),
      });
      const runtime = await readRuntime();
      expect(runtime).not.toHaveProperty("enabled");
      expect(runtime).toMatchObject({
        status,
        state: name,
        lastRunResult: typeof result === "number" ? String(result) : undefined,
      });
      expect(probeScheduledTaskExists("OpenClaw Gateway")).toBe(true);
      expect(isScheduledTaskDefinitelyNotRunning("OpenClaw Gateway")).toBe(status === "stopped");
    },
  );

  it.each([
    { status: 1, stdout: "-2147024894", missing: true },
    { status: 1, stdout: "-2147024893", missing: true },
    { status: 1, stdout: "-2147024891", missing: false },
    { status: 2, stdout: "-2147024894", missing: false },
    { status: 1, stdout: "-2147024894 trailing", missing: false },
    { status: 0, stdout: "not JSON", missing: false },
    { status: 0, stdout: "null", missing: false },
    { status: null, stdout: "", error: new Error("ENOENT"), missing: false },
  ])(
    "distinguishes missing tasks from unavailable inspection: %j",
    async ({ missing, ...response }) => {
      spawnSync.mockReturnValue(response);
      const runtime = await readRuntime();
      if (missing) {
        expect(runtime).toEqual({ status: "stopped", missingUnit: true });
        expect(isScheduledTaskDefinitelyNotRunning("OpenClaw Gateway")).toBe(false);
      } else {
        expect(runtime).toMatchObject({
          status: "unknown",
          missingUnit: false,
          inspectionFailure: { code: "service-runtime-inspection-failed" },
        });
      }
      expect(probeScheduledTaskExists("OpenClaw Gateway")).toBe(missing ? false : null);
    },
  );

  it.each(["sqlite-maintenance", "agent-embedded"] as const)(
    "distinguishes the inspecting maintenance scope from a live %s owner of a Ready task",
    async (role) => {
      const env = { OPENCLAW_STATE_DIR: tempDirs.make("schtasks-maintenance-") };
      const lock = await acquireGatewayLock({ env, role, allowInTests: true });
      if (!lock) {
        throw new Error("Expected state custody");
      }
      try {
        spawnSync.mockReturnValue({ status: 0, stdout: JSON.stringify({ state: 3 }) });
        const inspect = () =>
          readScheduledTaskRuntime(env, {
            commandInspection: {
              kind: "present",
              command: {
                programArguments: [process.execPath, "gateway", "--port", "18789"],
                environment: env,
              },
            },
          });
        await expect(inspect()).resolves.toMatchObject({ status: "unknown", state: "Ready" });
        await expect(lock.run(inspect)).resolves.toMatchObject({
          status: role === "sqlite-maintenance" ? "stopped" : "unknown",
          state: "Ready",
        });
      } finally {
        await lock.release();
      }
    },
  );

  it("requires current Scheduler running state before retiring the Startup owner", async () => {
    spawnSync
      .mockReturnValueOnce({
        status: 0,
        stdout: JSON.stringify({ state: 3, lastRunResult: 267009 }),
      })
      .mockReturnValueOnce({ status: 0, stdout: JSON.stringify({ state: 4, lastRunResult: 0 }) });
    await expect(waitForScheduledTaskRunningEvidence({})).resolves.toBe(true);
    expect(spawnSync).toHaveBeenCalledTimes(2);
  });

  it.each([
    { responseAfterMs: 4_999, expected: true },
    { responseAfterMs: 5_001, expected: false },
  ])("bounds stop verification when Ready arrives after $responseAfterMs ms", (task) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    spawnSync.mockImplementation((_command, _args, options) => {
      vi.setSystemTime(Date.now() + Math.min(task.responseAfterMs, options.timeout));
      return task.responseAfterMs > options.timeout
        ? {
            status: null,
            stdout: "",
            error: Object.assign(new Error("Native probe timed out"), { code: "ETIMEDOUT" }),
          }
        : { status: 0, stdout: JSON.stringify({ state: 3 }) };
    });
    try {
      expect(isScheduledTaskDefinitelyNotRunning("OpenClaw Gateway")).toBe(task.expected);
      expect(Date.now()).toBe(Math.min(task.responseAfterMs, 5_000));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { name: "Scheduler evidence", budgetMs: 15_000 },
    { name: "Startup reprobe", budgetMs: 5_000 },
  ])("bounds $name after the wall clock rewinds", async ({ name, budgetMs }) => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const wallStart = Date.now();
    spawnSync.mockReturnValue({ status: 0, stdout: JSON.stringify({ state: 3 }) });
    const settled = vi.fn();
    const wait = (
      name === "Scheduler evidence"
        ? waitForScheduledTaskRunningEvidence({})
        : waitForFallbackTakeoverRuntime(
            { OPENCLAW_SERVICE_KIND: "node", OPENCLAW_GATEWAY_PORT: "19011" },
            null,
            { status: "unknown" },
            { status: "stopped" },
          )
    ).then(settled);
    try {
      await vi.advanceTimersByTimeAsync(250);
      vi.setSystemTime(Date.now() - 600_000);
      await vi.advanceTimersByTimeAsync(budgetMs - 251);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith(
        name === "Scheduler evidence" ? false : expect.objectContaining({ status: "stopped" }),
      );
    } finally {
      vi.setSystemTime(wallStart + 20_000);
      await vi.advanceTimersByTimeAsync(250);
      await wait;
      vi.useRealTimers();
    }
  });

  it.each([
    { name: "hung probe", elapsedMs: undefined, expected: false },
    { name: "running before deadline", elapsedMs: 14_999, expected: true },
    { name: "running at deadline", elapsedMs: 15_000, expected: false },
  ])("bounds Scheduler takeover evidence for $name", async (task) => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    spawnSync.mockImplementation((_command, _args, options) => {
      now += task.elapsedMs ?? options.timeout;
      return task.elapsedMs === undefined
        ? {
            status: null,
            stdout: "",
            stderr: "",
            error: Object.assign(new Error("Native probe timed out"), { code: "ETIMEDOUT" }),
          }
        : { status: 0, stdout: JSON.stringify({ state: 4 }) };
    });
    try {
      await expect(waitForScheduledTaskRunningEvidence({})).resolves.toBe(task.expected);
      expect(now).toBe(task.elapsedMs ?? 15_000);
      expect(spawnSync).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    { task: "that is missing", first: { status: 1, stdout: "-2147024894" }, probes: 1 },
    {
      task: "removed during the command read",
      first: {
        status: 0,
        stdout: JSON.stringify({
          taskPath: "OpenClaw Gateway",
          state: 3,
          actions: [
            { type: 0, path: "C:\\gone\\gateway.cmd", arguments: "", workingDirectory: "" },
          ],
        }),
      },
      probes: 3,
    },
  ])("reports a Scheduled Task $task as not installed", async ({ first, probes }) => {
    const env = {
      USERPROFILE: "C:\\Users\\test",
      OPENCLAW_STATE_DIR: tempDirs.make("schtasks-status-"),
    };
    const platform = mockProcessPlatform("win32");
    spawnSync.mockReturnValueOnce(first).mockReturnValue({ status: 1, stdout: "-2147024894" });
    try {
      const state = await readGatewayServiceState(resolveGatewayService(), { env });
      expect(spawnSync).toHaveBeenCalledTimes(probes);
      expect(state).toMatchObject({
        installed: false,
        loadState: { status: "not-loaded" },
        runtime: { status: "stopped", missingUnit: true },
      });
    } finally {
      platform.mockRestore();
    }
  });

  it("names a Startup-folder login item instead of the missing Scheduled Task", async () => {
    const env = {
      USERPROFILE: tempDirs.make("schtasks-startup-home-"),
      APPDATA: tempDirs.make("schtasks-startup-appdata-"),
      OPENCLAW_WINDOWS_TASK_NAME: "Startup Fixture",
    };
    const startupPath = resolveStartupEntryPath(env);
    await fs.mkdir(path.dirname(startupPath), { recursive: true });
    await fs.writeFile(startupPath, "@rem synthetic Startup entry; never executed\r\n");
    spawnSync.mockReturnValue({ status: 1, stdout: "-2147024894" });
    const runtime = await readScheduledTaskRuntime(env);
    expect(runtime).toMatchObject({ windowsStartupEntry: true });
    expect(formatServiceLabel("Scheduled Task", runtime)).toBe("Startup-folder login item");
  });
});

describe("Scheduled Task load-state inspection", () => {
  let now = 0;

  beforeEach(() => {
    now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
  });
  afterEach(() => vi.restoreAllMocks());

  async function loadEnv(startup = false) {
    const env = {
      APPDATA: tempDirs.make("schtasks-load-state-"),
      OPENCLAW_WINDOWS_TASK_NAME: "Registration Fixture",
    };
    if (startup) {
      const startupPath = resolveStartupEntryPath(env);
      await fs.mkdir(path.dirname(startupPath), { recursive: true });
      await fs.writeFile(startupPath, "@rem synthetic Startup entry; never executed\r\n");
    }
    return env;
  }

  it.each([
    { timeoutMs: undefined, responseAfterMs: 45_000, expected: "loaded" },
    { timeoutMs: undefined, responseAfterMs: 60_001, expected: "unknown" },
    { timeoutMs: 200, responseAfterMs: 100, expected: "loaded" },
    { timeoutMs: 20_000, responseAfterMs: 45_000, expected: "unknown" },
    { timeoutMs: 200, responseAfterMs: 200, expected: "unknown", observation: "found" },
    { timeoutMs: 200, responseAfterMs: 200, expected: "unknown", observation: "missing" },
    {
      timeoutMs: 200,
      responseAfterMs: 150,
      expected: "unknown",
      observation: "missing",
      accessMs: 51,
    },
  ])(
    "bounds native registration taking $responseAfterMs ms by allowance $timeoutMs",
    async ({ timeoutMs, responseAfterMs, expected, observation, accessMs }) => {
      const env = await loadEnv(observation !== undefined);
      if (accessMs !== undefined) {
        vi.spyOn(fs, "access").mockImplementation(async () => {
          now += accessMs;
        });
      }
      spawnSync.mockImplementation((_command, _args, options) => {
        now += Math.min(responseAfterMs, options.timeout);
        return responseAfterMs > options.timeout
          ? {
              status: null,
              stdout: "",
              error: Object.assign(new Error("synthetic native timeout"), { code: "ETIMEDOUT" }),
            }
          : observation === "missing"
            ? { status: 1, stdout: "-2147024894" }
            : { status: 0, stdout: JSON.stringify({ state: 3 }) };
      });
      const loaded = await readGatewayServiceLoadState(
        { isLoaded: isScheduledTaskInstalled },
        { env, timeoutMs },
      );
      expect(loaded.status).toBe(expected);
      expect(now).toBe(Math.min(responseAfterMs, timeoutMs ?? 60_000) + (accessMs ?? 0));
      if (expected === "unknown" && accessMs === undefined) {
        expect(loaded).toMatchObject({
          inspectionReason: "windows-task-inspection-failed",
          ...(observation === undefined
            ? { detail: expect.stringContaining(`timed out after ${timeoutMs ?? 60_000} ms`) }
            : {}),
        });
      }
    },
  );

  it.each([
    { hresult: "-2147024894", startup: false, expected: "not-loaded" },
    { hresult: "-2147024894", startup: true, expected: "loaded" },
    { hresult: "-2147024891", startup: false, expected: "unknown" },
    { hresult: "-2147024891", startup: true, expected: "unknown" },
  ])(
    "distinguishes native result $hresult with Startup=$startup",
    async ({ hresult, startup, expected }) => {
      const env = await loadEnv(startup);
      spawnSync.mockReturnValue({ status: 1, stdout: hresult, stderr: "native-secret-canary" });
      const loaded = await readGatewayServiceLoadState(
        { isLoaded: isScheduledTaskInstalled },
        { env, timeoutMs: 200 },
      );
      expect(loaded.status).toBe(expected);
      if (expected === "unknown") {
        expect(loaded).toMatchObject({
          inspectionReason: "windows-task-inspection-failed",
          detail: expect.stringContaining("HRESULT 0x80070005"),
        });
        expect(JSON.stringify(loaded)).not.toContain("native-secret-canary");
      }
    },
  );
});
