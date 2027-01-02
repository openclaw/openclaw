import { spawn as spawnChild } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as processIdentity from "@openclaw/proc-safe/identity";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as processGroups from "../process/supervisor/service-child-group-ownership.js";
import type { ManagedRun, SpawnInput } from "../process/supervisor/types.js";
import { DURABLE_LAUNCHD_WRAPPER_SOURCE } from "./bash-process-launchd-wrapper.js";
import { launchdDurableSupervisor as supervisor } from "./bash-process-launchd.js";

const { spawn } = vi.hoisted(() => ({
  spawn: vi.fn<(input: SpawnInput) => Promise<ManagedRun>>(),
}));
vi.mock("@openclaw/proc-safe/identity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openclaw/proc-safe/identity")>();
  return {
    ...actual,
    isSupported: () => actual.isSupported(),
    readProcessIdentity: (pid: number) => actual.readProcessIdentity(pid),
  };
});
// mock-isolation: launchctl would load real jobs into the test host's launchd.
vi.mock("../process/supervisor/index.js", () => ({ getProcessSupervisor: () => ({ spawn }) }));
vi.mock("../infra/executable-path.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/executable-path.js")>()),
  resolveExecutablePath: (name: string) => name,
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const label = supervisor.unitName("quiet-raven:0123456789ab");
let dir: string;
const file = (suffix: string) => path.join(dir, "processes", `${label}${suffix}`);
const status = (value: object) => fs.writeFile(file(".status.json"), JSON.stringify(value));
const activity = { resultSettled: true, lastOutputAtMs: 0 };
const respond = (stdout = "", exitCode = 0, whileInFlight?: () => Promise<unknown>) =>
  spawn.mockImplementationOnce(async (input) => {
    input.assertCurrent?.();
    await whileInFlight?.();
    const exit = { reason: "exit" as const, stdout, stderr: "", exitCode, exitSignal: null };
    const wait = async () => ({ ...exit, durationMs: 1, timedOut: false, noOutputTimedOut: false });
    return { runId: "", activity, startedAtMs: 0, wait, cancel() {} };
  });
const list = (row?: string, whileInFlight?: () => Promise<unknown>) =>
  respond(`PID\tStatus\tLabel\n-\t0\tcom.apple.other\n${row ? `${row}\n` : ""}`, 0, whileInFlight);

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-launchd-"));
  await fs.mkdir(path.join(dir, "processes"));
  vi.stubEnv("OPENCLAW_STATE_DIR", dir);
  spawn.mockReset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", platform);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(dir, { recursive: true, force: true });
});

it("refuses non-Aqua hosts and bootstraps a private job without command env in the plist", async () => {
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  respond("Background\n");
  await expect(supervisor.requireHost()).rejects.toThrow("GUI (Aqua)");
  respond();
  const assertCurrent = vi.fn();
  const env = { GH_TOKEN: "synthetic-secret" };
  await supervisor.launch({
    id: "quiet-raven:0123456789ab",
    argv: ["true"],
    env,
    cwd: "/",
    logPath: file(".log"),
    assertCurrent,
  });
  expect(spawn.mock.calls[1]![0]).toMatchObject({
    argv: ["launchctl", "bootstrap", `gui/${process.getuid!()}`, file(".plist")],
  });
  expect(assertCurrent).toHaveBeenCalledOnce();
  const plist = await fs.readFile(file(".plist"), "utf8");
  expect(plist).toContain("<string>Interactive</string>");
  expect(plist).not.toContain("synthetic-secret");
  expect((await fs.stat(file(".plist"))).mode & 0o777).toBe(0o644);
  expect((await fs.stat(file(".spec.json"))).mode & 0o777).toBe(0o600);
});

it("limits standalone script mode to the launchd wrapper", async () => {
  vi.stubGlobal("__openclawStandaloneRootUrl", "file:///runtime/");
  respond();
  await supervisor.launch({
    id: "quiet-raven:0123456789ab",
    argv: ["true"],
    env: { HOME: dir, BUN_BE_BUN: "1" },
    cwd: dir,
    logPath: file(".log"),
    assertCurrent: vi.fn(),
  });
  expect(await fs.readFile(file(".plist"), "utf8")).toContain(
    "<key>EnvironmentVariables</key><dict><key>BUN_BE_BUN</key><string>1</string></dict>",
  );
  expect(JSON.parse(await fs.readFile(file(".spec.json"), "utf8")).env).toEqual({ HOME: dir });
});

it.each([
  ["running", { phase: "running", pgid: 42, startedAt: 1 }, "admitted"],
  [
    "quick exit",
    { phase: "exited", reason: "exit", exitCode: 3, pgid: 42, startedAt: 1 },
    "admitted",
  ],
  ["timeout", { phase: "exited", reason: "overall-timeout", pgid: 42, startedAt: 1 }, "admitted"],
  ["failed startup", { phase: "exited", reason: "spawn-error" }, "not-started"],
  ["missing acknowledgement", undefined, "unconfirmed"],
  ["incomplete acknowledgement", { phase: "running" }, "unconfirmed"],
] as const)("reports target startup from wrapper status: %s", async (_, record, expected) => {
  respond("", 0, async () => {
    if (record) {
      await status(record);
    }
  });
  if (expected === "unconfirmed") {
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "exec.launchd-ack": 10 }));
  }
  const launch = await supervisor.launch({
    id: "quiet-raven:0123456789ab",
    argv: ["true"],
    env: {},
    cwd: dir,
    logPath: file(".log"),
    confirmTarget: true,
  });
  expect(launch.targetLaunch).toBe(expected);
  expect(spawn).toHaveBeenCalledOnce();
});

it("maps launchctl list and wrapper facts; failures stay unknown", async () => {
  respond("", 1);
  await expect(supervisor.read(label)).rejects.toThrow("not confirmed");
  respond("unexpected output\n");
  await expect(supervisor.read(label)).rejects.toThrow("not confirmed");
  list(`4242\t0\t${label}`);
  await expect(supervisor.read(label)).resolves.toEqual({ state: "running", pid: 4242 });
  list(`-\t0\t${label}`);
  await expect(supervisor.read(label)).resolves.toEqual({ state: "running" });
  list();
  await expect(supervisor.read(label)).resolves.toEqual({ state: "missing" });
  list(`-\t0\t${label}`, () => status({ phase: "running", pgid: 999_999, startedAt: Date.now() }));
  await expect(supervisor.read(label)).resolves.toEqual({ state: "running" });
  await status({
    phase: "exited",
    exitCode: 3,
    exitSignal: null,
    reason: "exit",
    durationMs: 1234,
  });
  await expect(supervisor.read(label)).resolves.toMatchObject({ exitCode: 3, durationMs: 1234 });
  respond();
  await supervisor.cleanup(label);
  await expect(fs.stat(file(".status.json"))).rejects.toThrow();
});

it("checks the recorded process group after the wrapper is killed", async () => {
  const group = spawnChild("sleep", ["30"], { detached: true, stdio: "ignore" });
  const read = async (startedAt: number) => {
    await status({ phase: "running", pgid: group.pid, startedAt });
    list(`-\t-9\t${label}`);
    return supervisor.read(label);
  };
  expect(await read(Date.now())).toEqual({ state: "running" });
  expect(await read(Date.now() - os.uptime() * 1000 - 60_000)).toMatchObject({
    result: "supervisor-lost",
  });
  process.kill(-group.pid!, "SIGKILL");
  await once(group, "exit");
  expect(await read(Date.now())).toMatchObject({ state: "exited", result: "supervisor-lost" });
});

it.each([
  { resolution: 1, offset: 999, included: true },
  { resolution: 1, offset: 1002, included: false },
  { resolution: 10_000, offset: 19_999, included: true },
  { resolution: 10_000, offset: 20_999, included: true },
  { resolution: 10_000, offset: 21_000, included: false },
])(
  "accounts for birth resolution $resolution at exit offset $offset",
  async ({ resolution, offset, included }) => {
    const endedAt = Date.now() - 100;
    const pgid = 42;
    const pid = 43;
    vi.spyOn(process, "kill").mockReturnValue(true);
    vi.spyOn(processIdentity, "isSupported").mockReturnValue(true);
    vi.spyOn(processIdentity, "readProcessIdentity").mockReturnValue({
      pid,
      parentPid: pgid,
      startTimeMicros: endedAt * 1000 + offset,
      startTimeResolutionMicros: resolution,
      exited: false,
    });
    vi.spyOn(processGroups, "describeLiveProcesses").mockImplementation((include) =>
      [
        { pid, pgid },
        { pid: 44, pgid: 45 },
      ]
        .filter(include)
        .map((row) => ({ pid: row.pid })),
    );
    await status({
      phase: "exited",
      pgid,
      startedAt: endedAt - 10,
      durationMs: 10,
      exitCode: 0,
      exitSignal: null,
      reason: "exit",
    });
    await expect(supervisor.read(label)).resolves.toMatchObject({
      state: "exited",
      survivors: included ? [{ pid }] : [],
    });
  },
);

async function runWrapper(command: string, signal: AbortSignal, timeoutMs = 0) {
  const statusPath = path.join(dir, "status.json");
  const wrapper = path.join(dir, "wrapper.cjs");
  const spec = path.join(dir, "spec.json");
  const logPath = path.join(dir, "out.log");
  await fs.writeFile(wrapper, DURABLE_LAUNCHD_WRAPPER_SOURCE);
  const env = { PATH: "/usr/bin:/bin", SECRET: "s" };
  await fs.writeFile(
    spec,
    JSON.stringify({
      argv: ["/bin/sh", "-c", command],
      cwd: dir,
      env,
      logPath,
      statusPath,
      timeoutMs,
      killGraceMs: 500,
    }),
  );
  const child = spawnChild(process.execPath, [wrapper, spec], { stdio: "ignore" });
  try {
    await once(child, "exit", { signal });
  } catch (error) {
    child.kill();
    throw error;
  }
  await expect(fs.stat(spec)).rejects.toThrow();
  const recorded = JSON.parse(await fs.readFile(statusPath, "utf8"));
  return { status: recorded, log: await fs.readFile(logPath, "utf8") };
}

it("wrapper records the command's exit while what it left running keeps running", async ({
  signal,
}) => {
  const run = await runWrapper(
    `
    mkfifo ready
    echo "$SECRET-out"
    (echo ready > ready; exec sleep 600) &
    echo $! > leftover.pid
    read -r _ < ready
    exit 3
  `,
    signal,
  );
  const leftover = Number(await fs.readFile(path.join(dir, "leftover.pid"), "utf8"));
  try {
    expect(run.status).toMatchObject({ phase: "exited", exitCode: 3, reason: "exit" });
    expect(run.log).toBe("s-out\n");
    await status(run.status);
    let observed = await supervisor.read(label);
    while (observed.state === "exited" && observed.survivors === undefined) {
      await delay(50, undefined, { signal });
      observed = await supervisor.read(label);
    }
    expect(observed).toMatchObject({ state: "exited", exitCode: 3 });
    expect(observed.state === "exited" && observed.survivors?.map(({ pid }) => pid)).toEqual([
      leftover,
    ]);
  } finally {
    process.kill(leftover, "SIGKILL");
  }
  const timeout = await runWrapper("trap '' TERM; sleep 30 & wait", signal, 300);
  expect(timeout.status).toMatchObject({
    reason: "overall-timeout",
    exitSignal: expect.stringMatching(/^SIG(TERM|KILL)$/),
  });
  expect(timeout.status.durationMs).toBeLessThan(5000);
});
