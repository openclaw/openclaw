import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveGatewayLifecycleContext } from "../cli/daemon-cli/lifecycle-context.js";
import type * as ConfigIO from "../config/io.js";
import type * as GatewayLock from "../infra/gateway-lock.js";
import type { WindowsProcessSnapshotEntry } from "./schtasks-process-snapshot.js";
import {
  readScheduledTaskRuntime as readRuntime,
  resolveFallbackRuntime,
} from "./schtasks-runtime.js";
import type { GatewayServiceReadOptions } from "./service-types.js";
import { readGatewayServiceState, resolveGatewayService } from "./service.js";
import {
  formatWindowsTaskSupervisorChildArgument as supervisorChild,
  WINDOWS_TASK_SUPERVISOR_FLAG,
} from "./windows-task-supervisor-contract.js";

const { native, resetNative } = vi.hoisted(() => {
  const defaults = () => ({
    command: ["C:\\runtime-b\\node.exe", "C:\\openclaw\\entry.js", "gateway", "--port", "18789"],
    processes: [] as WindowsProcessSnapshotEntry[] | null,
    state: 4,
    ownerAlive: false,
    ownerPid: 42,
    ownerPort: 18789 as number | undefined,
    ownerTask: "OpenClaw Gateway",
    environment: undefined as Record<string, string> | undefined,
    reads: 0,
    custodyReleased: false,
    changed: undefined as "present" | "absent" | "unavailable" | undefined,
  });
  const fixture = defaults();
  return { native: fixture, resetNative: () => Object.assign(fixture, defaults()) };
});
vi.mock("../config/io.js", async (original) => ({
  ...(await original<typeof ConfigIO>()),
  createConfigIO: () => ({ readBestEffortConfig: async () => ({}) }),
}));
vi.mock("./schtasks-layout.js", async (original) => ({
  ...(await original<typeof import("./schtasks-layout.js")>()),
  readScheduledTaskCommand: async (_env: unknown, options?: GatewayServiceReadOptions) => {
    if (native.custodyReleased) {
      throw new Error("Command inspection reopened retired runtime pin custody.");
    }
    const first = native.changed && native.reads++ === 0;
    if (first && native.changed === "absent") {
      options?.onCommandInspection?.({ kind: "absent" });
      return null;
    }
    if (first && native.changed === "unavailable") {
      const error = new Error("Synthetic initial inspection failure");
      options?.onCommandInspection?.({ kind: "unavailable", error });
      throw error;
    }
    const command = {
      programArguments: first
        ? ["C:\\runtime-a\\node.exe", ...native.command.slice(1)]
        : native.command,
      ...(native.environment ? { environment: native.environment } : {}),
    };
    options?.onCommandInspection?.({ kind: "present", command });
    return command;
  },
}));
vi.mock("./schtasks-state-probe.js", async (original) => ({
  ...(await original<typeof import("./schtasks-state-probe.js")>()),
  probeScheduledTaskState: () => ({ status: "found", state: native.state }),
}));
vi.mock("./schtasks-process-snapshot.js", async (original) => ({
  ...(await original<typeof import("./schtasks-process-snapshot.js")>()),
  readWindowsProcessSnapshot: () => native.processes,
}));
vi.mock("../infra/windows-port-pids.js", async (original) => ({
  ...(await original<typeof import("../infra/windows-port-pids.js")>()),
  readWindowsPortUsageSync: () => "free",
}));
// mock-isolation: Synthetic task ownership must not read the real Gateway lease database.
vi.mock("../infra/gateway-owner-lease.js", () => {
  const readOwner = () => {
    if (native.custodyReleased) {
      throw new Error("Lease inspection reopened retired shared-state custody.");
    }
    return native.ownerAlive
      ? {
          state: "live",
          pid: native.ownerPid,
          port: native.ownerPort,
          supervisor: { kind: "schtasks", name: native.ownerTask },
        }
      : undefined;
  };
  return { readGatewayOwnerLease: readOwner, readGatewayOwnerLeaseAsync: async () => readOwner() };
});
vi.mock("../infra/gateway-lock.js", async (original) => ({
  ...(await original<typeof GatewayLock>()),
  readActiveGatewayLockIdentity: async () =>
    native.ownerAlive ? { pid: native.ownerPid, port: native.ownerPort } : undefined,
}));
beforeEach(() => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  resetNative();
});

function environmentPort() {
  native.command = native.command.slice(0, -2);
  native.environment = { OPENCLAW_GATEWAY_PORT: "18789" };
}
function processEntry(pid = 42, argv = native.command) {
  return { ProcessId: pid, CommandLine: argv.map((a) => (/\s/u.test(a) ? `"${a}"` : a)).join(" ") };
}
function controlRuntime() {
  const installed = { programArguments: native.command, environment: native.environment };
  return resolveFallbackRuntime({}, installed, "control", performance.now() + 5_000);
}
async function expectUnidentified(status = "unknown") {
  const runtime = await readRuntime({});
  expect([runtime.status, runtime.pid]).toEqual([status, undefined]);
  return runtime;
}

it.each<[string, Partial<typeof native>]>([
  ["direct", {}],
  ["supervised", {}],
  ["other-pid", { ownerPid: 43 }],
  ["other-port", { ownerPort: 19848 }],
  ["other-task", { ownerTask: "Another Gateway" }],
  ["other-command", {}],
  ["unowned", { ownerAlive: false }],
])("binds env-only process observation to its file owner: %s", async (kind, owner) => {
  environmentPort();
  Object.assign(native, { ownerAlive: true }, owner);
  const actual =
    kind === "other-command"
      ? ["C:\\runtime-a\\node.exe", ...native.command.slice(1)]
      : native.command;
  const argv = kind === "supervised" ? [...actual, supervisorChild(65536)] : actual;
  native.processes = [processEntry(42, argv)];
  const runtime = await readRuntime({});
  // File PID, port, and captured argv identify a process, not its Scheduler supervisor.
  const matches = kind === "direct" || kind === "supervised" || kind === "other-task";
  expect([runtime.status, runtime.pid]).toEqual(matches ? ["running", 42] : ["unknown", undefined]);
});

it("keeps an unleased env-only child unknown", async () => {
  native.state = 3;
  environmentPort();
  native.processes = [processEntry()];
  expect((await readRuntime({})).status).toBe("unknown");
  expect(await controlRuntime()).toMatchObject({ status: "unknown" });
});

// Server 2022 returns these native image names without readable command lines.
const protectedProcesses = [
  { ProcessId: 0, Name: "System Idle Process", CommandLine: null },
  { ProcessId: 4, Name: "System", CommandLine: null },
  { ProcessId: 2604, Name: "MpDefenderCoreService.exe", CommandLine: null },
  { ProcessId: 9999, Name: "powershell.exe", CommandLine: "powershell.exe -NoProfile" },
];

it.each([
  ["C:\\runtime-b\\bun.exe", "stopped", false],
  ["node.exe", "unknown", false],
  ["C:\\runtime-b\\node.exe", "unknown", true],
] as const)("classifies %s: %s (unreadable=%s)", async (executable, expected, unreadable) => {
  native.state = 3;
  native.command[0] = executable;
  native.processes = unreadable
    ? [...protectedProcesses, { ProcessId: 42, Name: undefined, CommandLine: null }]
    : protectedProcesses;
  await expectUnidentified(expected);
});

it.each(["present", "absent", "unavailable"] as const)("pins %s observation", async (initial) => {
  native.changed = initial;
  native.processes = [processEntry(43)];
  const state = await readGatewayServiceState(resolveGatewayService(), { env: {} });
  expect(state.command?.programArguments[0]).toBe(
    initial === "present" ? "C:\\runtime-a\\node.exe" : undefined,
  );
  expect([state.running, state.runtime?.status]).toEqual([false, "unknown"]);
});

it.each(["present", "absent"] as const)(
  "observes the captured %s lifecycle command after database custody is retired",
  async (initial) => {
    native.changed = initial;
    native.processes = [processEntry(43)];
    const context = await resolveGatewayLifecycleContext(resolveGatewayService());
    native.custodyReleased = true;
    for (let poll = 0; poll < 2; poll += 1) {
      expect(await context.probeService.readCommand({})).toBe(context.command ?? null);
      const runtime = await context.probeService.readRuntime({}, { timeoutMs: 5_000 });
      expect([runtime.status, runtime.pid]).toEqual(["unknown", undefined]);
    }
  },
);

it.each([
  [undefined, "unknown"],
  [18789, "unknown"],
  [19848, "stopped"],
] as const)("preserves live file custody with port %s as %s", async (port, status) => {
  native.state = 3;
  native.ownerAlive = true;
  native.ownerPort = port;
  native.ownerTask = "Another supervisor";
  native.processes = [processEntry(42, ["powershell.exe"])];
  await expectUnidentified(status);
});
afterEach(() => vi.restoreAllMocks());

it.each<[number, string]>([
  [4, "Running"],
  [3, "Ready"],
])("keeps replaced owner unknown in state %s", async (state, name) => {
  native.state = state;
  native.ownerAlive = true;
  native.processes = [processEntry(42, ["C:\\runtime-a\\node.exe", ...native.command.slice(1)])];
  const options = state === 4 ? { timeoutMs: 5_000 } : undefined;
  const runtime = await readRuntime({}, options);
  expect([runtime.status, runtime.state, runtime.pid]).toEqual(["unknown", name, undefined]);
});

it("reports the process matching the installed command, excluding its task supervisor", async () => {
  native.processes = [
    processEntry(42, [...native.command, WINDOWS_TASK_SUPERVISOR_FLAG]),
    processEntry(43),
  ];
  expect(await readRuntime({})).toMatchObject({ status: "running", pid: 43 });
});

it.each(["observe", "control", "control-env"])("supervisor unknown: %s", async (mode) => {
  native.state = mode === "observe" ? 3 : 4;
  const envPort = mode === "control-env";
  if (envPort) {
    environmentPort();
  }
  native.processes = [
    ...(envPort ? [] : protectedProcesses),
    {
      ...(envPort ? {} : { Name: "node.exe" }),
      ...processEntry(42, [...native.command, WINDOWS_TASK_SUPERVISOR_FLAG]),
    },
  ];
  if (mode === "observe") {
    await expectUnidentified();
  } else {
    expect(await controlRuntime()).toMatchObject({ status: "unknown" });
  }
});

it.each([
  ["unavailable", null, "unknown"],
  ["incomplete", [{ ProcessId: 42, CommandLine: null }], "unknown"],
  ["confirmed absence", [{ ProcessId: 43, CommandLine: "powershell.exe" }], "stopped"],
] as const)("distinguishes process evidence: %s", async (_evidence, snapshot, expected) => {
  native.state = 3;
  native.processes = snapshot === null ? null : [...snapshot];
  expect((await expectUnidentified(expected)).state).toBe("Ready");
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const CASES = "slot release rollback forward env resident other old no-slot corrupt bad";
it.each(CASES.split(" "))("matches launcher child: %s", async (k) => {
  const root = tempDirs.make("schtasks-launcher-");
  const at = (r: string) => path.join(root, r);
  const w = (r: string, s = "") => {
    fs.mkdirSync(path.dirname(at(r)), { recursive: true });
    fs.writeFileSync(at(r), s);
  };
  ["g/releases/r1", "g/releases/r0", "o", "n"].forEach((d) => w(`${d}/openclaw/dist/index.js`));
  ["g/openclaw-launcher.mjs", "n/openclaw/release-launcher-forward.mjs"].forEach((f) => w(f));
  w("n/openclaw/.openclaw-launcher", at("g/openclaw-launcher.mjs"));
  if (k !== "no-slot") {
    const dest = at(k === "rollback" ? "o/openclaw" : "g/releases/r1/openclaw");
    fs.symlinkSync(dest, at("g/openclaw"), "junction");
  }
  const p = k === "bad" ? '"trial","target":"releases/r0' : '"committed","target":"releases/r1';
  const j = k === "rollback" ? '"rolled-back","previous":"../o' : p;
  w("g/releases/.trial", k === "corrupt" ? "{bad" : `{"v":2,"phase":${j}/openclaw"}`);
  native.command[1] = at(k === "forward" ? "n/openclaw/dist/index.js" : "g/openclaw-launcher.mjs");
  if (k === "env") {
    environmentPort();
    Object.assign(native, { ownerAlive: true, ownerPid: 43 });
  }
  const d = { release: "g/releases/r1", old: "g/releases/r0", rollback: "o", other: "o" }[k];
  const child = native.command.with(1, at(`${d ?? "g"}/openclaw/dist/index.js`));
  native.processes = [processEntry(41), ...(k === "resident" ? [] : [processEntry(43, child)])];
  native.state = k === "resident" ? 3 : 4;
  const ok = ["slot", "release", "rollback", "forward", "env"].includes(k);
  const rt = await readRuntime({});
  expect([rt.status, rt.pid]).toEqual(ok ? ["running", 43] : ["unknown", undefined]);
  const term = await resolveFallbackRuntime({}, { programArguments: native.command }, "terminate");
  expect(term.pid).toBe(k === "env" ? undefined : 41);
});
