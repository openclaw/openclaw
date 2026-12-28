import type { SpawnSyncOptions, SpawnSyncReturns } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { readGatewayLockProcessNamespace } from "../infra/gateway-lock-payload.js";
import { resolveGatewayLockPaths } from "../infra/gateway-lock.js";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { readScheduledTaskRuntime, resolveFallbackRuntime } from "./schtasks-runtime.js";
import type { GatewayServiceCommandConfig } from "./service-types.js";
import { readGatewayServiceState, resolveGatewayService } from "./service.js";

type NativeResult = Pick<SpawnSyncReturns<string>, "stdout" | "stderr" | "status" | "error">;
const native = vi.hoisted(() =>
  vi.fn<(command: string, args?: readonly string[], options?: SpawnSyncOptions) => NativeResult>(),
);
vi.mock("node:child_process", async () => ({
  ...(await vi.importActual<typeof import("node:child_process")>("node:child_process")),
  spawnSync: native,
}));

vi.mock("./schtasks-layout.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./schtasks-layout.js")>()),
  readScheduledTaskCommand: vi.fn(async () => command("gateway")),
}));

let now = 0;
let processOutput = "";
let portOutput = "";
let processElapsed = 0;
let processExit = 0;
let schedulerElapsed = 0;
let schedulerMissing = true;
let schedulerState = 4;
let portElapsed = 0;
let portExit = 0;
let portError: Error | undefined;
let portThrow: Error | undefined;

function result(stdout: string, status = 0, error?: Error): NativeResult {
  return { stdout, stderr: "", status, ...(error ? { error } : {}) };
}

function command(kind: "gateway" | "node"): GatewayServiceCommandConfig {
  return {
    programArguments: ["C:\\node.exe", "C:\\openclaw\\entry.js", kind, "run", "--port", "18789"],
  };
}

const portCalls = () =>
  native.mock.calls.filter(([, args]) => args?.join(" ").includes("Get-NetTCPConnection"));
const snapshot = (...entries: Array<{ ProcessId?: number; CommandLine: string | null }>) =>
  JSON.stringify([{ ProcessId: 111, CommandLine: "powershell.exe Get-CimInstance" }, ...entries]);
const observe = (kind: "gateway" | "node" = "gateway", installed = command(kind)) =>
  resolveFallbackRuntime({ OPENCLAW_SERVICE_KIND: kind }, installed, "observe", 100);

beforeEach(() => {
  mockProcessPlatform("win32");
  vi.spyOn(performance, "now").mockImplementation(() => now);
  now = processElapsed = portElapsed = portExit = schedulerElapsed = 0;
  processExit = 0;
  schedulerState = 4;
  schedulerMissing = true;
  portError = portThrow = undefined;
  processOutput = snapshot();
  portOutput = "0\r\n";
  native.mockReset();
  native.mockImplementation((_executable, args) => {
    const script = args?.join(" ") ?? "";
    if (args?.includes("-EncodedCommand")) {
      now += schedulerElapsed;
      return schedulerMissing
        ? result("-2147024894", 1)
        : result(JSON.stringify({ state: schedulerState }));
    }
    if (script.includes("Get-CimInstance Win32_Process")) {
      now += processElapsed;
      return result(processOutput, processExit);
    }
    if (script.includes("Get-NetTCPConnection")) {
      now += portElapsed;
      if (portThrow) {
        throw portThrow;
      }
      return result(portOutput, portExit, portError);
    }
    throw new Error("Unexpected native inspection");
  });
});
afterEach(() => vi.restoreAllMocks());

it.each([false, true])(
  "carries StartupEntry executable only before deadline expiry=%s",
  async (expired) => {
    const startup = "C:\\Startup\\gateway.cmd";
    const script = "C:\\service\\gateway.cmd";
    vi.spyOn(fs, "readFile").mockImplementation(async (pathname) =>
      Buffer.from(
        pathname === startup
          ? `@echo off\r\nstart "" /min C:\\Windows\\System32\\cmd.exe /d /c "${script}"\r\n`
          : `@echo off\r\n"C:\\node.exe" "C:\\openclaw\\entry.js" gateway run --port 18789\r\n`,
      ),
    );
    processElapsed = expired ? 101 : 1;
    const state = await readGatewayServiceState(resolveGatewayService(), {
      env: {},
      windowsStartupEntry: startup,
      timeoutMs: 100,
    });
    expect(state.effectiveExecutable).toBe(expired ? undefined : "C:\\node.exe");
    expect(state.command?.programArguments).toEqual(command("gateway").programArguments);
    expect(state.runtime?.status).toBe(expired ? "unknown" : "stopped");
  },
);

it.each(["gateway", "node"] as const)("ignores PID 0 for %s", async (kind) => {
  processOutput = snapshot({ ProcessId: 0, CommandLine: null });
  processElapsed = 40.25;
  const runtime = await observe(kind);
  expect(runtime.status).toBe("stopped");
  expect(runtime.missingUnit).not.toBe(true);
  expect(portCalls()).toHaveLength(kind === "gateway" ? 1 : 0);
  if (kind === "gateway") {
    expect(portCalls()[0]?.[2]?.timeout).toBe(59);
  }
});

it.each(["gateway", "node"] as const)("identifies %s in incomplete snapshots", async (kind) => {
  const installed = command(kind);
  processOutput = JSON.stringify([
    { ProcessId: 111, CommandLine: null },
    { ProcessId: 4242, CommandLine: installed.programArguments.join(" ") },
  ]);
  const runtime = await observe(kind, installed);
  expect(runtime).toMatchObject({ status: "running", pid: 4242 });
  expect(portCalls()).toHaveLength(0);
});

it.each<["gateway" | "node", string, string]>([
  ["gateway", "unparseable command", snapshot({ ProcessId: 222, CommandLine: "node\0 gateway" })],
  [
    "gateway",
    "missing pid",
    snapshot({ CommandLine: command("gateway").programArguments.join(" ") }),
  ],
  ["node", "null command", snapshot({ ProcessId: 222, CommandLine: null })],
  ["gateway", "empty output", ""],
  ["gateway", "empty array", "[]"],
  ["gateway", "missing fields", "[{}]"],
  ["gateway", "invalid JSON", "not-json"],
])("keeps %s snapshots with %s unknown", async (kind, _label, output) => {
  processOutput = output;
  const runtime = await observe(kind);
  expect(runtime.status).toBe("unknown");
  expect(runtime.missingUnit).not.toBe(true);
  expect(portCalls()).toHaveLength(0);
});

it.each([
  ["busy listener", "1", 0, 0, 0, 100],
  ["unverifiable count", "", 0, 0, 0, 100],
  ["native failure", "0", 1, 0, 0, 100],
  ["sub-millisecond remainder", "0", 0, 99.75, 0, undefined],
  ["late free observation", "0", 0, 30, 71, 70],
] as const)(
  "does not report stopped after %s",
  async (_label, output, exit, processMs, portMs, timeout) => {
    portOutput = output;
    portExit = exit;
    if (exit) {
      portError = new Error("listener inspection unavailable");
    }
    processElapsed = processMs;
    portElapsed = portMs;
    const runtime = await resolveFallbackRuntime({}, command("gateway"), "observe", 100);
    expect(runtime.status).toBe("unknown");
    expect(portCalls()).toHaveLength(timeout === undefined ? 0 : 1);
    expect(portCalls()[0]?.[2]?.timeout).toBe(timeout);
  },
);

it("retains a listener cleanup refusal rather than reporting stopped", async () => {
  const error = new CommandProcessCleanupError();
  portThrow = error;
  const inspection = resolveFallbackRuntime({}, command("gateway"), "observe", 100);
  await expect(inspection).rejects.toBe(error);
});
it.each([
  { queryMs: 40, expired: false },
  { queryMs: 100, expired: true },
])("charges registered query $queryMs ms to its deadline", async ({ queryMs, expired }) => {
  const { readScheduledTaskCommand } =
    await vi.importActual<typeof import("./schtasks-layout.js")>("./schtasks-layout.js");
  const taskName = "\\Custom\\Gateway";
  const action = {
    type: 0,
    path: "C:\\node.exe",
    arguments: '"C:\\openclaw\\entry.js" gateway',
    workingDirectory: "",
  };
  native.mockImplementation(() => {
    now += queryMs;
    return result(JSON.stringify({ taskPath: taskName, state: 4, actions: [action] }));
  });
  const inspection = readScheduledTaskCommand(
    { OPENCLAW_WINDOWS_TASK_NAME: taskName },
    { requireLoaded: true, timeoutMs: 100 },
  );
  if (expired) {
    await expect(inspection).rejects.toMatchObject({
      reason: "windows-task-inspection-failed",
      timeoutMs: 0,
    });
  } else {
    await expect(inspection).resolves.toMatchObject({
      programArguments: [action.path, "C:\\openclaw\\entry.js", "gateway"],
    });
  }
  expect(native).toHaveBeenCalledOnce();
  expect(native.mock.calls.map((call) => call[2]?.timeout)).toEqual([100]);
});

it.each([
  { queryMs: 40, processMs: 30, missing: true },
  { queryMs: 100, processMs: 0, missing: false },
])("shares the deadline after $queryMs ms", async ({ queryMs, processMs, missing }) => {
  if (missing) {
    vi.spyOn(fs, "access").mockResolvedValue(undefined);
  }
  schedulerMissing = missing;
  schedulerElapsed = queryMs;
  processElapsed = processMs;
  const inspection = readScheduledTaskRuntime(
    missing ? { APPDATA: "C:\\fixture", OPENCLAW_SERVICE_KIND: "gateway" } : {},
    { timeoutMs: 100 },
  );
  if (missing) {
    await expect(inspection).resolves.toMatchObject({ status: "stopped" });
    expect(native.mock.calls.map((call) => call[2]?.timeout)).toEqual([100, 60, 30]);
  } else {
    await expect(inspection).rejects.toThrow("Scheduled Task inspection deadline expired");
    expect(native).toHaveBeenCalledTimes(1);
  }
});

it.each([
  { timeoutMs: undefined, elapsedMs: 5_480, expired: false, nativeBudget: 60_000 },
  { timeoutMs: 10_000, elapsedMs: 5_480, expired: false, nativeBudget: 10_000 },
  { timeoutMs: 100, elapsedMs: 100, expired: true, nativeBudget: 100 },
  { timeoutMs: undefined, elapsedMs: 60_000, expired: true, nativeBudget: 60_000 },
])(
  "observes a matching process within budget $timeoutMs after $elapsedMs ms",
  async ({ timeoutMs, elapsedMs, expired, nativeBudget }) => {
    schedulerMissing = false;
    processElapsed = elapsedMs;
    processOutput = snapshot({
      ProcessId: 4242,
      CommandLine: command("gateway").programArguments.join(" "),
    });
    const inspection = readScheduledTaskRuntime({}, { timeoutMs });
    if (expired) {
      await expect(inspection).rejects.toThrow("Scheduled Task inspection deadline expired");
    } else {
      await expect(inspection).resolves.toMatchObject({ status: "running", pid: 4242 });
    }
    const processCalls = native.mock.calls.filter(([, args]) =>
      args?.join(" ").includes("Get-CimInstance Win32_Process"),
    );
    expect(processCalls).toHaveLength(1);
    expect(processCalls[0]?.[2]?.timeout).toBe(nativeBudget);
  },
);

it("does not treat native process inspection failure as stopped proof", async () => {
  schedulerMissing = false;
  schedulerState = 3;
  processExit = 1;
  await expect(readScheduledTaskRuntime({})).resolves.toMatchObject({ status: "unknown" });
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function lockedState(pid?: number) {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-login-item-") };
  if (pid !== undefined) {
    const { stateLockPath, configPath } = resolveGatewayLockPaths(env);
    await fs.mkdir(path.dirname(stateLockPath), { recursive: true });
    await fs.writeFile(
      stateLockPath,
      JSON.stringify({
        pid,
        createdAt: new Date().toISOString(),
        configPath,
        port: 18789,
        processNamespace: readGatewayLockProcessNamespace(),
      }),
    );
  }
  return env;
}

it.each([
  ["null command and no lock", null, undefined, "0", "stopped"],
  ["empty command and no lock", "", undefined, "0", "stopped"],
  ["null command and a dead lock owner", null, 2 ** 30, "0", "stopped"],
  ["null command and a busy port", null, undefined, "1", "unknown"],
] as const)("reads a login item with %s", async (_label, CommandLine, pid, port, status) => {
  const env = await lockedState(pid);
  processOutput = snapshot({ ProcessId: 222, CommandLine });
  portOutput = port;
  const installed = { ...command("gateway"), environment: env };
  const runtime = await resolveFallbackRuntime({}, installed, "observe", 100);
  expect(runtime.status).toBe(status);
});

it("does not read the lock while the port is busy", async () => {
  processOutput = snapshot({ ProcessId: 222, CommandLine: null });
  portOutput = "1";
  const readFile = vi.spyOn(fs, "readFile");
  const installed = { ...command("gateway"), environment: await lockedState(process.pid) };
  const runtime = await resolveFallbackRuntime({}, installed, "observe", 100);
  expect(runtime.status).toBe("unknown");
  expect(readFile).not.toHaveBeenCalled();
});

it("stops waiting for a slow lock file at the inspection limit", async () => {
  processOutput = snapshot({ ProcessId: 222, CommandLine: null });
  const installed = { ...command("gateway"), environment: await lockedState() };
  const readFile = vi.spyOn(fs, "readFile").mockImplementation(() => {
    now += 100;
    return new Promise(() => {});
  });
  const runtime = await resolveFallbackRuntime({}, installed, "observe", 100);
  expect(runtime.status).toBe("unknown");
  expect(readFile).toHaveBeenCalledTimes(1);
});

it("keeps a login item unknown when the lock owner cannot be read", async () => {
  const env = await lockedState(process.pid);
  processOutput = snapshot({ ProcessId: process.pid, CommandLine: null });
  const startup = "C:\\Startup\\gateway.cmd";
  const script = "C:\\service\\gateway.cmd";
  const readFile = fs.readFile.bind(fs);
  vi.spyOn(fs, "readFile").mockImplementation(async (pathname, options) => {
    if (pathname === startup) {
      return Buffer.from(
        `@echo off\r\nstart "" /min C:\\Windows\\System32\\cmd.exe /d /c "${script}"\r\n`,
      );
    }
    return pathname === script
      ? Buffer.from(
          `@echo off\r\nset "OPENCLAW_STATE_DIR=${env.OPENCLAW_STATE_DIR}"\r\n"C:\\node.exe" "C:\\openclaw\\entry.js" gateway run --port 18789\r\n`,
        )
      : readFile(pathname, options);
  });
  const state = await readGatewayServiceState(resolveGatewayService(), {
    env: {},
    windowsStartupEntry: startup,
    timeoutMs: 100,
  });
  expect(portCalls()).toHaveLength(1);
  expect(state.runtime).toMatchObject({
    status: "unknown",
    inspectionFailure: {
      detail: expect.stringContaining("owner identity could not be verified"),
    },
  });
});

it("keeps a Scheduled Task unknown when a process cannot be read", async () => {
  schedulerMissing = false;
  schedulerState = 3;
  processOutput = snapshot({ ProcessId: 222, CommandLine: null });
  await expect(readScheduledTaskRuntime(await lockedState())).resolves.toMatchObject({
    status: "unknown",
  });
});

it("does not infer stop for termination from a hidden process", async () => {
  processOutput = snapshot({ ProcessId: 222, CommandLine: null });
  await expect(
    resolveFallbackRuntime({}, command("gateway"), "terminate", 100),
  ).resolves.toMatchObject({ status: "unknown" });
  expect(portCalls()).toHaveLength(0);
});
