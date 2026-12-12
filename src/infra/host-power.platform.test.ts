import type { ChildProcess, ExecFileOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";

const command = vi.hoisted(() => vi.fn());
const real = vi.hoisted(() => ({
  execFile: undefined as typeof import("node:child_process").execFile | undefined,
}));
const linuxReader = vi.hoisted(() => vi.fn(() => "battery" as const));
const pipeGuard = vi.hoisted(() => vi.fn());
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const PARENT_ONLY = "OPENCLAW_HOST_POWER_TEST_PARENT_ONLY";

vi.mock("node:child_process", async (importOriginal) => {
  const childProcess = await importOriginal<typeof import("node:child_process")>();
  real.execFile = childProcess.execFile;
  // host-power.ts promisifies execFile; the custom form is what it calls.
  const execFile = Object.assign(() => {}, { [promisify.custom]: command });
  return { ...childProcess, execFile };
});
vi.mock("./host-power-readers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./host-power-readers.js")>()),
  readLinuxPowerSource: linuxReader,
}));
vi.mock("./windows-install-roots.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./windows-install-roots.js")>()),
  getWindowsPowerShellExePath: () => POWERSHELL,
}));
vi.mock("./windows-appcontainer-spawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./windows-appcontainer-spawn.js")>()),
  assertAppContainerSpawnSupported: pipeGuard,
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  command.mockReset();
  linuxReader.mockClear();
  pipeGuard.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function loadFor(value: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { ...platform, value });
  return await import("./host-power.js");
}

/** A command that finished with this output. */
function finished(stdout: string) {
  const child = { unref: vi.fn(), kill: vi.fn(), stdin: null, stdout: null, stderr: null };
  return Object.assign(Promise.resolve({ stdout }), { child });
}

/** Runs this script in a real child in place of the power command, with the same options. */
function runCommand(script: string) {
  command.mockImplementation((_file: string, _args: string[], options: ExecFileOptions) =>
    promisify(real.execFile!)(process.execPath, ["-e", script], options),
  );
}

/** Routes process "exit" listeners to an emitter, so a test can exit without ending the worker. */
function captureProcessExit(): EventEmitter {
  const exits = new EventEmitter();
  for (const method of ["on", "once", "removeListener"] as const) {
    const original = process[method].bind(process);
    vi.spyOn(process, method).mockImplementation((event, listener) => {
      if (event === "exit") {
        exits[method](event, listener);
        return process;
      }
      return original(event, listener);
    });
  }
  const listeners = process.listeners.bind(process);
  vi.spyOn(process, "listeners").mockImplementation((event) =>
    event === "exit" ? exits.listeners(event) : listeners(event),
  );
  return exits;
}

const POWER_LINE_STATUS =
  "Add-Type -AssemblyName System.Windows.Forms; " +
  "[System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus";

it.each([
  ["darwin", "/usr/bin/pmset", ["-g", "ps"], "Now drawing from 'Battery Power'\n"],
  [
    "win32",
    POWERSHELL,
    ["-NoProfile", "-NonInteractive", "-Command", POWER_LINE_STATUS],
    "Offline\r\n",
  ],
] as const)(
  "reads the power source on %s through its command",
  async (value, file, args, stdout) => {
    vi.stubEnv(PARENT_ONLY, "1");
    command.mockReturnValue(finished(stdout));
    const { getHostPowerSource } = await loadFor(value);
    expect(getHostPowerSource()).toBe("ac");
    await vi.waitFor(() => expect(getHostPowerSource()).toBe("battery"));
    expect(command).toHaveBeenCalledTimes(1);
    const [calledFile, calledArgs, options] = command.mock.calls[0]!;
    expect(calledFile).toBe(file);
    expect(calledArgs).toEqual(args);
    expect(options).toMatchObject({ signal: expect.any(AbortSignal), windowsHide: true });
    // Only the diagnostic part of the environment reaches the command.
    expect(options.env).toBeDefined();
    expect(Object.keys(options.env)).not.toContain(PARENT_ONLY);
    expect(pipeGuard).toHaveBeenCalledOnce();
  },
);

it("reads ac without starting PowerShell where Windows cannot create child pipes", async () => {
  pipeGuard.mockImplementation(() => {
    throw new Error("child pipes are not supported here");
  });
  command.mockResolvedValue({ stdout: "Offline\r\n" });
  const { readCurrentHostPowerSource } = await loadFor("win32");
  await expect(readCurrentHostPowerSource()).resolves.toBe("ac");
  expect(command).not.toHaveBeenCalled();
});

// Bun lists only timers as active resources; Node, which CI runs, also lists processes and pipes.
it.skipIf(Boolean(process.versions.bun))(
  "keeps nothing of a one-shot host alive while a power command runs",
  async () => {
    const exits = captureProcessExit();
    runCommand(`setTimeout(() => console.log("Now drawing from 'Battery Power'"), 200)`);
    const { readCurrentHostPowerSource } = await loadFor("darwin");
    Object.defineProperty(process, "platform", platform);
    const holding = () =>
      process
        .getActiveResourcesInfo()
        .filter((resource) => /^(ProcessWrap|PipeWrap|Timeout)$/u.test(resource)).length;
    const before = holding();
    const reading = readCurrentHostPowerSource();
    expect(command).toHaveBeenCalledOnce();
    expect(holding()).toBe(before);
    await expect(reading).resolves.toBe("battery");
    // Its exit cleanup ends with it.
    expect(exits.listenerCount("exit")).toBe(0);
  },
);

it("stops a power command that is still running when OpenClaw exits", async () => {
  const exits = captureProcessExit();
  runCommand("setTimeout(() => {}, 60_000)");
  const { readCurrentHostPowerSource } = await loadFor("darwin");
  Object.defineProperty(process, "platform", platform);
  const reading = readCurrentHostPowerSource();
  const { child } = command.mock.results[0]!.value as { child: ChildProcess };
  try {
    exits.emit("exit", 0);
    // Without the exit cleanup, only the 10 s command timeout would end it.
    await vi.waitFor(() => expect(child.signalCode).toBe("SIGTERM"), { timeout: 2_000 });
    await expect(reading).resolves.toBe("ac");
  } finally {
    child.kill("SIGKILL");
  }
});

it.each([
  ["linux", "battery", 1],
  ["freebsd", "ac", 0],
] as const)("reads the power source on %s without a command", async (value, expected, reads) => {
  const { getHostPowerSource } = await loadFor(value);
  expect(getHostPowerSource()).toBe(expected);
  expect(linuxReader).toHaveBeenCalledTimes(reads);
  expect(command).not.toHaveBeenCalled();
});
