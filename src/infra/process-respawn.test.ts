import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  formatWindowsTaskSupervisorChildArgument,
  WINDOWS_TASK_SUPERVISOR_CHILD_FLAG,
} from "../daemon/windows-task-supervisor-contract.js";
import { captureFullEnv, deleteTestEnvValue } from "../test-utils/env.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { acquireGatewayStateOwner } from "./gateway-state-owner.js";
import { SUPERVISOR_HINT_ENV_VARS } from "./supervisor-markers.js";

const spawnMock = vi.hoisted(() => vi.fn());
const triggerOpenClawRestartMock = vi.hoisted(() => vi.fn());
const scheduleLaunchdHandoffMock = vi.hoisted(() =>
  vi.fn(
    (
      ..._args: unknown[]
    ): { ok: true; value: Promise<boolean> } | { ok: false; error: string } => ({
      ok: true,
      value: Promise.resolve(true),
    }),
  ),
);
const isContainerEnvironmentMock = vi.hoisted(() => vi.fn(() => false));

vi.mock("node:child_process", async () => {
  const { mockNodeBuiltinModule } = await import("openclaw/plugin-sdk/test-node-mocks");
  return mockNodeBuiltinModule(
    () => vi.importActual<typeof import("node:child_process")>("node:child_process"),
    {
      spawn: (...args: unknown[]) => spawnMock(...args),
    },
  );
});
vi.mock("./restart.js", () => ({
  triggerOpenClawRestart: (...args: unknown[]) => triggerOpenClawRestartMock(...args),
}));
vi.mock("../daemon/launchd-restart-handoff.js", () => ({
  scheduleDetachedLaunchdRestartHandoff: (...args: unknown[]) =>
    scheduleLaunchdHandoffMock(...args),
}));
vi.mock("./container-environment.js", () => ({
  isContainerEnvironment: () => isContainerEnvironmentMock(),
}));

import { expectNoCalls } from "../test-utils/mock-call-assertions.js";
import {
  respawnGatewayProcessForUpdate,
  resolveGatewayRestartDecision,
  restartGatewayProcessWithFreshPid,
} from "./process-respawn.js";

const originalArgv = [...process.argv];
const originalExecArgv = [...process.execArgv];
const envSnapshot = captureFullEnv();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("does not respawn or schedule a launchd handoff while Doctor owns maintenance", () => {
  const root = tempDirs.make("openclaw-respawn-maintenance-");
  process.env.OPENCLAW_STATE_DIR = root;
  delete process.env.OPENCLAW_NO_RESPAWN;
  spawnMock.mockReturnValue(mockDetachedChild(6161));
  const owner = acquireGatewayStateOwner({
    databasePath: path.join(root, "state", "openclaw.sqlite"),
  });
  try {
    for (const respawn of [respawnGatewayProcessForUpdate, restartGatewayProcessWithFreshPid]) {
      expect(respawn({ decision: { mode: "supervised", supervisor: "launchd" } })).toMatchObject({
        mode: "failed",
        detail: expect.stringContaining("maintenance"),
      });
    }
    expectNoCalls(spawnMock, scheduleLaunchdHandoffMock);
  } finally {
    owner.release();
  }
});

it.each([undefined, "1"])(
  "leaves launcher replacements to the launcher (NO_RESPAWN=%s)",
  (noRespawn) => {
    process.env.OPENCLAW_STATE_DIR = tempDirs.make("openclaw-respawn-launcher-");
    if (noRespawn) {
      process.env.OPENCLAW_NO_RESPAWN = noRespawn;
    } else {
      delete process.env.OPENCLAW_NO_RESPAWN;
    }
    process.env.OPENCLAW_LAUNCHER_IPC = "1";
    expect(resolveGatewayRestartDecision()).toEqual({ mode: "supervised", supervisor: "launcher" });
    expect(restartGatewayProcessWithFreshPid()).toEqual({ mode: "supervised", exitCode: 0 });
    expect(respawnGatewayProcessForUpdate()).toEqual({ mode: "supervised", exitCode: 0 });
    expect(spawnMock).not.toHaveBeenCalled();
  },
);

afterEach(() => {
  envSnapshot.restore();
  process.argv = [...originalArgv];
  process.execArgv = [...originalExecArgv];
  spawnMock.mockClear();
  triggerOpenClawRestartMock.mockClear();
  scheduleLaunchdHandoffMock.mockReset();
  scheduleLaunchdHandoffMock.mockReturnValue({
    ok: true,
    value: Promise.resolve(true),
  });
  isContainerEnvironmentMock.mockReset();
  isContainerEnvironmentMock.mockReturnValue(false);
  vi.restoreAllMocks();
});

function clearSupervisorHints() {
  for (const key of SUPERVISOR_HINT_ENV_VARS) {
    deleteTestEnvValue(key);
  }
}

beforeEach(() => {
  clearSupervisorHints();
  process.env.OPENCLAW_STATE_DIR = tempDirs.make("openclaw-respawn-");
});

function setupSupervisor(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}) {
  mockProcessPlatform(platform);
  Object.assign(process.env, env);
}

function setupWindowsGateway() {
  setupSupervisor("win32", {
    OPENCLAW_SERVICE_MARKER: "openclaw",
    OPENCLAW_SERVICE_KIND: "gateway",
  });
}

function mockDetachedChild(pid: number) {
  return { pid, kill: vi.fn(), on: vi.fn(), unref: vi.fn() };
}

function setupUpdate(platform: NodeJS.Platform, pid: number, entry = "/repo/dist/index.js") {
  setupSupervisor(platform);
  process.execArgv = [];
  process.argv = [
    platform === "win32" ? "C:\\Program Files\\node.exe" : "/usr/local/bin/node",
    entry,
    "gateway",
    "run",
  ];
  const child = mockDetachedChild(pid);
  spawnMock.mockReturnValue(child);
  return child;
}

describe("restartGatewayProcessWithFreshPid", () => {
  it("keeps OPENCLAW_NO_RESPAWN ahead of inherited supervisor hints", () => {
    setupSupervisor("darwin", {
      OPENCLAW_NO_RESPAWN: "1",
      LAUNCH_JOB_LABEL: "ai.openclaw.gateway",
    });

    expect(resolveGatewayRestartDecision()).toEqual({ mode: "disabled", reason: "no-respawn" });
    expect(restartGatewayProcessWithFreshPid()).toEqual({ mode: "disabled" });
    expectNoCalls(triggerOpenClawRestartMock, spawnMock);
  });

  it.each([
    [
      "injected and real",
      { OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.gateway", LAUNCH_JOB_LABEL: "ai.openclaw.gateway" },
    ],
    ["injected only", { OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.gateway" }],
    ["real job only", { LAUNCH_JOB_LABEL: "ai.openclaw.gateway" }],
    ["real XPC job only", { XPC_SERVICE_NAME: "ai.openclaw.gateway" }],
  ] as const)("schedules launchd handoff with %s markers", (_name, env) => {
    setupSupervisor("darwin", env);
    const result = restartGatewayProcessWithFreshPid();
    expect(result.mode).toBe("supervised");
    expect(result.handoffSpawned).toBeInstanceOf(Promise);
    expect(scheduleLaunchdHandoffMock).toHaveBeenCalledOnce();
    expect(scheduleLaunchdHandoffMock).toHaveBeenCalledWith({
      mode: "start-after-exit",
      waitForPid: process.pid,
    });
    expectNoCalls(triggerOpenClawRestartMock, spawnMock);
  });

  it("returns failed when the launchd handoff cannot be scheduled", () => {
    setupSupervisor("darwin", { OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.gateway" });
    scheduleLaunchdHandoffMock.mockReturnValue({ ok: false, error: "spawn EPERM" });

    expect(restartGatewayProcessWithFreshPid()).toEqual({
      mode: "failed",
      detail: "spawn EPERM",
    });
  });

  it("does not schedule kickstart on non-darwin platforms", () => {
    mockProcessPlatform("linux");
    process.env.INVOCATION_ID = "abc123";
    process.env.OPENCLAW_LAUNCHD_LABEL = "ai.openclaw.gateway";

    const result = restartGatewayProcessWithFreshPid();

    expect(result.mode).toBe("supervised");
    expectNoCalls(scheduleLaunchdHandoffMock, triggerOpenClawRestartMock, spawnMock);
  });

  it.each([
    [
      "inherited XPC state",
      "darwin",
      { XPC_SERVICE_NAME: "ai.openclaw.mac", OPENCLAW_PROFILE: "mac" },
    ],
    ["unmanaged Unix", "linux", {}],
    [
      "generic service markers",
      "linux",
      { OPENCLAW_SERVICE_MARKER: "openclaw", OPENCLAW_SERVICE_KIND: "gateway" },
    ],
  ] as const)("keeps the tracked PID with %s", (name, platform, env) => {
    setupSupervisor(platform, env);
    if (name === "unmanaged Unix") {
      delete process.env.OPENCLAW_NO_RESPAWN;
      process.execArgv = ["--import", "tsx"];
      process.argv = ["/usr/local/bin/node", "/repo/dist/index.js", "gateway", "run"];
      spawnMock.mockReturnValue({ pid: 4242, unref: vi.fn() });
    }
    expect(restartGatewayProcessWithFreshPid()).toEqual({
      mode: "disabled",
      detail: "unmanaged: use in-process restart to keep custom supervisor PID tracking stable",
    });
    expectNoCalls(triggerOpenClawRestartMock, spawnMock);
  });

  it("returns supervised when OPENCLAW_SYSTEMD_UNIT is set", () => {
    setupSupervisor("linux", { OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway.service" });
    expect(restartGatewayProcessWithFreshPid().mode).toBe("supervised");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("exits to external supervision without invoking inherited native restart hooks", () => {
    setupSupervisor("win32", {
      OPENCLAW_SUPERVISOR_MODE: "external",
      OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Gateway",
    });

    expect(restartGatewayProcessWithFreshPid()).toEqual({ mode: "supervised" });
    expectNoCalls(triggerOpenClawRestartMock, spawnMock);
  });

  it("returns supervised when OpenClaw gateway task markers are set on Windows", () => {
    setupWindowsGateway();
    triggerOpenClawRestartMock.mockReturnValue({ ok: true, method: "schtasks" });
    expect(restartGatewayProcessWithFreshPid().mode).toBe("supervised");
    expect(triggerOpenClawRestartMock).toHaveBeenCalledOnce();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("returns the task-supervisor restart code without launching a detached handoff", () => {
    setupWindowsGateway();
    process.argv = [...originalArgv, formatWindowsTaskSupervisorChildArgument(305419896)];

    expect(restartGatewayProcessWithFreshPid()).toEqual({
      mode: "supervised",
      exitCode: 305419896,
    });
    expectNoCalls(triggerOpenClawRestartMock, spawnMock);
  });

  it("rejects a task-supervisor child without its private restart marker", () => {
    setupWindowsGateway();
    process.argv = [...originalArgv, WINDOWS_TASK_SUPERVISOR_CHILD_FLAG];

    expect(restartGatewayProcessWithFreshPid()).toEqual({
      mode: "failed",
      detail: "Windows task supervisor restart marker is missing or invalid",
    });
    expect(triggerOpenClawRestartMock).not.toHaveBeenCalled();
  });

  it("returns disabled on Windows without Scheduled Task markers", () => {
    clearSupervisorHints();
    mockProcessPlatform("win32");

    const result = restartGatewayProcessWithFreshPid();

    expect(result.mode).toBe("disabled");
    expect(result.detail).toContain("Scheduled Task");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("returns disabled in containers so PID 1 stays alive for in-process restart", () => {
    delete process.env.OPENCLAW_NO_RESPAWN;
    setupSupervisor("linux");
    isContainerEnvironmentMock.mockReturnValue(true);

    expect(restartGatewayProcessWithFreshPid()).toEqual({
      mode: "disabled",
      detail: "container: use in-process restart to keep PID 1 alive",
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("ignores node task script hints for gateway restart detection on Windows", () => {
    clearSupervisorHints();
    mockProcessPlatform("win32");
    process.env.OPENCLAW_TASK_SCRIPT = "C:\\openclaw\\node.cmd";
    process.env.OPENCLAW_TASK_SCRIPT_NAME = "node.cmd";
    process.env.OPENCLAW_SERVICE_MARKER = "openclaw";
    process.env.OPENCLAW_SERVICE_KIND = "node";

    const result = restartGatewayProcessWithFreshPid();

    expect(result.mode).toBe("disabled");
    expectNoCalls(triggerOpenClawRestartMock, spawnMock);
  });
});

describe("respawnGatewayProcessForUpdate", () => {
  const execve = Object.getOwnPropertyDescriptor(process, "execve");
  const setExecve = (value: typeof process.execve) =>
    Object.defineProperty(process, "execve", { configurable: true, writable: true, value });

  beforeEach(() => {
    setExecve(undefined);
  });

  afterEach(() => {
    if (execve) {
      Object.defineProperty(process, "execve", execve);
    }
  });

  it.each(["linux", "darwin"] as const)("keeps the process and its terminal on %s", (platform) => {
    setupUpdate(platform, 4141, import.meta.filename);
    const replace = vi.fn((): never => {
      throw new Error("process replaced");
    });
    setExecve(replace);

    expect(respawnGatewayProcessForUpdate({ env: { OPENCLAW_TEST_HANDOFF: "1" } })).toEqual({
      mode: "failed",
      detail: "process replaced",
    });
    expect(replace).toHaveBeenCalledExactlyOnceWith(
      process.execPath,
      [process.execPath, import.meta.filename, "gateway", "run"],
      expect.objectContaining({ OPENCLAW_TEST_HANDOFF: "1" }),
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("does not replace the process when the entry file is missing", () => {
    setupUpdate("linux", 4242, path.join(tempDirs.make("openclaw-respawn-entry-"), "openclaw.mjs"));
    const replace = vi.fn((): never => {
      throw new Error("process replaced");
    });
    setExecve(replace);

    expect(respawnGatewayProcessForUpdate()).toMatchObject({
      mode: "failed",
      detail: expect.stringContaining("ENOENT"),
    });
    expect(replace).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("spawns on Windows even when execve exists", () => {
    setupUpdate("win32", 4343, import.meta.filename);
    const replace = vi.fn((): never => {
      throw new Error("process replaced");
    });
    setExecve(replace);

    expect(respawnGatewayProcessForUpdate()).toMatchObject({ mode: "spawned", pid: 4343 });
    expect(replace).not.toHaveBeenCalled();
  });

  it("keeps OPENCLAW_NO_RESPAWN semantics for update restarts", () => {
    process.env.OPENCLAW_NO_RESPAWN = "1";

    expect(respawnGatewayProcessForUpdate()).toEqual({
      mode: "disabled",
      detail: "OPENCLAW_NO_RESPAWN",
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      "Windows pnpm entry",
      "win32",
      5151,
      "C:\\openclaw\\node_modules\\.pnpm\\openclaw@2026.6.5\\node_modules\\openclaw\\dist\\index.js",
      "C:\\openclaw\\node_modules\\openclaw\\openclaw.mjs",
    ],
    [
      "Unix pnpm entry",
      "linux",
      7171,
      "/app/node_modules/.pnpm/openclaw@2026.6.5/node_modules/openclaw/dist/entry.js",
      "/app/node_modules/openclaw/openclaw.mjs",
    ],
    [
      "another package's pnpm entry",
      "linux",
      8181,
      "/app/node_modules/.pnpm/@anthropic+sdk@1.0.0/node_modules/@anthropic/sdk/dist/index.js",
      "/app/node_modules/.pnpm/@anthropic+sdk@1.0.0/node_modules/@anthropic/sdk/dist/index.js",
    ],
    ["inherited macOS XPC state", "darwin", 6161, "/repo/dist/index.js", "/repo/dist/index.js"],
  ] as const)("spawns a detached update with %s", (_name, platform, pid, entry, expectedEntry) => {
    setupUpdate(platform, pid, entry);
    if (platform === "darwin") {
      process.env.XPC_SERVICE_NAME = "ai.openclaw.mac";
    }
    expect(respawnGatewayProcessForUpdate()).toMatchObject({ mode: "spawned", pid });
    expect(spawnMock).toHaveBeenCalledWith(process.execPath, [expectedEntry, "gateway", "run"], {
      detached: true,
      env: process.env,
      stdio: "inherit",
    });
  });

  it("does not pass a dev reset to the updated Gateway", () => {
    setupUpdate("linux", 7272);
    process.argv = [
      "/usr/local/bin/node",
      "/repo/openclaw.mjs",
      "--dev",
      "gateway",
      "--reset",
      "--password",
      "--reset",
      "--port",
      "19001",
    ];

    expect(respawnGatewayProcessForUpdate()).toMatchObject({ mode: "spawned", pid: 7272 });
    expect(spawnMock).toHaveBeenCalledWith(
      process.execPath,
      ["/repo/openclaw.mjs", "--dev", "gateway", "--password", "--reset", "--port", "19001"],
      expect.anything(),
    );
  });

  it("registers a no-op detached child error listener before unref", () => {
    const child = setupUpdate("linux", 9191);

    const result = respawnGatewayProcessForUpdate();

    if (result.mode !== "spawned") {
      throw new Error("Expected a spawned update child");
    }
    expect(result.child).toBe(child);
    expect(child.on).toHaveBeenCalledWith("error", expect.any(Function));
    const errorListener = child.on.mock.calls.find(([event]) => event === "error")?.[1];
    expect(() => errorListener?.(new Error("spawn ENOENT"))).not.toThrow();
    expect(child.unref).toHaveBeenCalledOnce();
    const onCallOrder = child.on.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY;
    const unrefCallOrder = child.unref.mock.invocationCallOrder[0] ?? Number.NEGATIVE_INFINITY;
    expect(onCallOrder).toBeLessThan(unrefCallOrder);
  });

  it("returns failed when update detached respawn throws", () => {
    delete process.env.OPENCLAW_NO_RESPAWN;
    setupSupervisor("linux");

    spawnMock.mockImplementation(() => {
      throw new Error("spawn failed");
    });

    expect(respawnGatewayProcessForUpdate()).toMatchObject({
      mode: "failed",
      detail: expect.stringContaining("spawn failed"),
    });
  });
});
