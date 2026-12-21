import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";

const command = vi.hoisted(() => vi.fn());
const linuxReader = vi.hoisted(() => vi.fn(() => "battery" as const));
const pipeGuard = vi.hoisted(() => vi.fn());
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const PARENT_ONLY = "OPENCLAW_HOST_POWER_TEST_PARENT_ONLY";

vi.mock("node:child_process", async (importOriginal) => {
  const childProcess = await importOriginal<typeof import("node:child_process")>();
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
    expect(options.env).toBeDefined();
    expect(Object.keys(options.env)).not.toContain(PARENT_ONLY);
    expect(pipeGuard).toHaveBeenCalledOnce();
  },
);

it("reads ac without starting PowerShell where Windows cannot create child pipes", async () => {
  pipeGuard.mockImplementation(() => {
    throw new Error("child pipes are not supported here");
  });
  const { getHostPowerSource } = await loadFor("win32");
  getHostPowerSource();
  await Promise.resolve();
  expect(getHostPowerSource()).toBe("ac");
  expect(command).not.toHaveBeenCalled();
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
