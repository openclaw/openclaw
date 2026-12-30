import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normalizeConfigIoDeps,
  resolveConfigIncludesForRead,
} from "../../config/io.read-helpers.js";
import { resolveConfigPath, resolveStateDir } from "../../config/paths.js";
import * as roots from "../../infra/windows-install-roots.js";
import { buildEncodedPowerShellArgs } from "../../infra/windows-powershell-spawn.js";
import * as processes from "../../infra/windows-process-start.js";
import * as commands from "../../process/exec.js";
import * as stdio from "../../process/owned-stdio.js";
import { getProcessSupervisor } from "../../process/supervisor/index.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withTempDir } from "../../test-utils/temp-dir.js";
import { withMockedWindowsPlatform } from "../../test-utils/vitest-spies.js";
import { computerCapabilities, runExit } from "./computer.test-support.js";
import {
  openNativeReadinessWindow,
  prepareNativeComputerLaunch,
} from "./native-computer-launch.js";
import {
  assertWindowsComputerSession,
  createWindowsLoginProbe,
  prepareWindowsComputerLaunch,
} from "./windows-computer-launch.js";

const launch = {
  argv: ["node", "worker.js"],
  env: { DISPLAY: ":99", WAYLAND_DISPLAY: "wayland-9", XAUTHORITY: "/stale", WAYLAND_SOCKET: "4" },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function windowsRelayPlan(input: Parameters<typeof prepareWindowsComputerLaunch>[0]) {
  using probe = vi
    .spyOn(commands, "runExec")
    .mockResolvedValueOnce({ stdout: "relay", stderr: "" });
  const plan = await prepareWindowsComputerLaunch(input);
  expect(probe).toHaveBeenCalledOnce();
  return plan;
}

function windowsLaunchData(script: string): { profile: NodeJS.ProcessEnv } {
  const data = /FromBase64String\('([^']+)'\)/u.exec(script)?.[1];
  return JSON.parse(Buffer.from(data ?? "", "base64").toString());
}

describe.runIf(process.platform === "linux")("native computer seat", () => {
  function fixture() {
    vi.spyOn(process, "getuid").mockReturnValue(1001);
    const seat = {
      User: "1001",
      Class: "user",
      Type: "x11",
      Active: "yes",
      Remote: "no",
      LockedHint: "no",
      Desktop: "xfce",
      Seat: "seat0",
      Display: ":3",
    };
    const replies: Record<string, string> = {
      ActiveSession: "c1",
      GetActive: "b false",
      XAUTHORITY: "/run/user/1001/gdm/Xauthority",
      WAYLAND_DISPLAY: "wayland-2",
      AvailableDeviceTypes: "u 3",
      AvailableSourceTypes: "u 1",
      "-queryExtensions": "    XTEST  (opcode: 132)",
      "/usr/bin/xdpyinfo": "",
      "/tmp/.X11-unix/X3": "",
      "/run/user/1001/wayland-2": "",
    };
    const query = vi.spyOn(commands, "runExec").mockImplementation(async (_command, args) => {
      const stdout =
        args[0] === "show-session"
          ? Object.entries(seat)
              .map((pair) => pair.join("="))
              .join("\n")
          : args.at(-1) === "list"
            ? (replies.list ??
              JSON.stringify([
                {
                  name: "org.xfce.ScreenSaver",
                  session: replies.ActiveSession,
                  connection: ":1.22",
                },
              ]))
            : replies[args[0] === "show-seat" ? "ActiveSession" : (args.at(-1) ?? "")];
      if (stdout === undefined) {
        throw new Error("missing prerequisite");
      }
      return { stdout, stderr: "" };
    });
    return { seat, replies, query };
  }

  it.each([
    { User: "1002" },
    { Remote: "yes" },
    { LockedHint: "yes" },
    { Active: "no" },
    { Class: "greeter" },
    { Seat: "seat1" },
    { Type: "tty" },
    { Display: "localhost:10" },
    { Display: ":3.1" },
  ])("rejects unsuitable login %o", async (change) => {
    Object.assign(fixture().seat, change);
    await expect(prepareNativeComputerLaunch(launch)).rejects.toThrow(
      "COMPUTER_DRIVER_UNAVAILABLE",
    );
  });

  it.each([
    ["active", undefined],
    ["inactive", "COMPUTER_DRIVER_UNAVAILABLE"],
    ["unknown", "COMPUTER_DRIVER_UNAVAILABLE"],
    ["cancelled", "cancelled"],
    ["expired", "DESKTOP_CHECK_FAILED:timeout"],
    ["cleanup", "cleanup failed"],
  ])(
    "settles Linux readiness against the login after worker cleanup (%s)",
    async (state, failure) => {
      const { checkNativeGatewayDesktop } = await import("./computer-process.js");
      const { seat, query } = fixture();
      const supervisor = getProcessSupervisor();
      const controller = new AbortController();
      const computerUse = computerCapabilities({
        id: "cua-computer",
        label: "Fixture",
        generation: "one",
      });
      const exited = createDeferredCore<ReturnType<typeof runExit>>();
      vi.spyOn(supervisor, "spawn").mockImplementation(async ({ onStdout }) => ({
        runId: "fixture",
        startedAtMs: 0,
        activity: { resultSettled: false, lastOutputAtMs: 0 },
        cancel: vi.fn(),
        wait: () => exited.promise,
        stdin: {
          write(data) {
            const message: { type: string } = JSON.parse(data.toString());
            if (message.type === "check") {
              onStdout?.(JSON.stringify({ type: "checked", verified: true, computerUse }) + "\n");
            } else if (message.type === "stop") {
              exited.resolve(runExit());
            }
          },
          end() {},
        },
      }));
      const cleanup = vi.fn(async () => {
        if (state === "inactive") {
          seat.Active = "no";
        } else if (state === "unknown") {
          query.mockRejectedValueOnce(new Error("seat unavailable"));
        } else if (state === "cancelled") {
          controller.abort(new Error("cancelled"));
        } else if (state === "expired") {
          vi.spyOn(performance, "now").mockReturnValue(performance.now() + 120_001);
        } else if (state === "cleanup") {
          throw new Error("cleanup failed");
        }
      });
      vi.spyOn(supervisor, "acquireScopeCleanup").mockReturnValue(cleanup);
      const result = checkNativeGatewayDesktop({
        signal: controller.signal,
        assertCurrent: vi.fn(),
        update: vi.fn(),
      });
      if (failure) {
        await expect(result).rejects.toThrow(failure);
      } else {
        await expect(result).resolves.toEqual(computerUse);
      }
      expect(cleanup).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [undefined, 5000, 5000],
    [100, 100, 101],
    [8500, 8500, 8501],
  ] as const)(
    "uses independent Linux session and XTEST waits (%s)",
    async (value, session, x11) => {
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({ "desktop.linux-session": value, "desktop.x11-probe": value && value + 1 }),
      );
      const { query } = fixture();
      await prepareNativeComputerLaunch(launch);
      expect(query).toHaveBeenCalledWith(
        "/usr/bin/loginctl",
        expect.any(Array),
        expect.objectContaining({ timeoutMs: session }),
      );
      expect(query).toHaveBeenCalledWith(
        "/usr/bin/xdpyinfo",
        ["-queryExtensions"],
        expect.objectContaining({ timeoutMs: x11 }),
      );
    },
  );

  it("requires an unlocked Xfce session at launch and on reuse, then recovers without reconfiguration", async () => {
    const { replies, query } = fixture();
    replies.GetActive = "b true";
    await expect(prepareNativeComputerLaunch(launch)).rejects.toThrow(/unlock/i);
    replies.GetActive = "b false";
    const { assertLogin } = await prepareNativeComputerLaunch(launch);
    expect(query).toHaveBeenCalledWith(
      "/usr/bin/busctl",
      [
        "--user",
        "--auto-start=no",
        "call",
        ":1.22",
        "/org/xfce/ScreenSaver",
        "org.xfce.ScreenSaver",
        "GetActive",
      ],
      expect.objectContaining({
        baseEnv: expect.objectContaining({
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1001/bus",
        }),
      }),
    );
    replies.GetActive = "b true";
    await expect(assertLogin!()).rejects.toThrow(/unlock/i);
    replies.GetActive = "false";
    await expect(assertLogin!()).rejects.toThrow(/verify/i);
    delete replies.GetActive;
    await expect(assertLogin!()).rejects.toThrow(/verify/i);
    replies.GetActive = "b false";
    await assertLogin!();
  });

  it.each([
    "[]",
    "not a service list",
    JSON.stringify([{ name: "org.xfce.ScreenSaver", session: "c2", connection: ":1.22" }]),
    JSON.stringify([{ name: "org.freedesktop.ScreenSaver", session: "c1", connection: ":1.7" }]),
  ])("does not accept missing or mismatched lock evidence: %s", async (list) => {
    const { replies } = fixture();
    replies.list = list;
    await expect(prepareNativeComputerLaunch(launch)).rejects.toThrow(/verify/i);
  });

  it("rechecks the bound login, lock service and seat before reuse", async () => {
    const { seat, replies, query } = fixture();
    const { assertLogin } = await prepareNativeComputerLaunch(launch);
    query.mockClear();
    await assertLogin!();
    expect(query.mock.calls.map(([, args]) => args.slice(0, 2))).toEqual([
      ["show-session", "c1"],
      ["--user", "--acquired"],
      ["--user", "--auto-start=no"],
      ["show-seat", "seat0"],
    ]);
    for (const change of [
      { LockedHint: "yes" },
      { Active: "no" },
      { User: "1002" },
      { Display: ":4" },
      { Type: "wayland" },
    ]) {
      const original = { ...seat };
      Object.assign(seat, change);
      await expect(assertLogin!()).rejects.toThrow("COMPUTER_DRIVER_UNAVAILABLE");
      Object.assign(seat, original);
    }
    replies.ActiveSession = "c2";
    await expect(assertLogin!()).rejects.toThrow("COMPUTER_DRIVER_UNAVAILABLE");
    replies.ActiveSession = "c1";
    query.mockRejectedValueOnce(new Error("loginctl unavailable"));
    await expect(assertLogin!()).rejects.toThrow("COMPUTER_DRIVER_UNAVAILABLE");
  });

  it("uses the display socket for Xorg screen zero without rewriting DISPLAY", async () => {
    const { seat, query } = fixture();
    seat.Display = ":3.0";
    const { env } = await prepareNativeComputerLaunch(launch);
    expect(env.DISPLAY).toBe(":3.0");
    expect(query).toHaveBeenCalledWith(
      "/usr/bin/test",
      ["-S", "/tmp/.X11-unix/X3"],
      expect.anything(),
    );
  });

  it("checks Xorg with the background user's default authority, not the setup terminal's", async () => {
    const { replies, query } = fixture();
    delete replies.XAUTHORITY;
    const { env } = await prepareNativeComputerLaunch({
      ...launch,
      env: { XDG_SESSION_ID: "c1", DISPLAY: ":3", XAUTHORITY: "/terminal", HOME: "/home/test" },
    });
    expect(env.XAUTHORITY).toBeUndefined();
    expect(query).toHaveBeenCalledWith(
      "/usr/bin/xdpyinfo",
      ["-queryExtensions"],
      expect.objectContaining({
        baseEnv: { DISPLAY: ":3", HOME: "/home/test", XAUTHORITY: undefined },
      }),
    );
  });

  it("uses the current Xorg login and retries after missing input support", async () => {
    const { replies } = fixture();
    replies["-queryExtensions"] = "RANDR";
    await expect(prepareNativeComputerLaunch(launch)).rejects.toThrow("XTEST");
    replies["-queryExtensions"] = " XTEST";
    replies.ActiveSession = "c2";
    const { env } = await prepareNativeComputerLaunch(launch);
    expect(env).toMatchObject({
      DISPLAY: ":3",
      XAUTHORITY: "/run/user/1001/gdm/Xauthority",
      XDG_SESSION_ID: "c2",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1001/bus",
    });
    expect(env.WAYLAND_DISPLAY).toBeUndefined();
    expect(env.WAYLAND_SOCKET).toBeUndefined();
    expect(launch.env.DISPLAY).toBe(":99");
  });

  it("binds proof to the worker login and strips unrelated environment values", async () => {
    const { replies } = fixture();
    const { env, argv } = await prepareNativeComputerLaunch({
      ...launch,
      env: {
        ...launch.env,
        OPENCLAW_PROFILE: "fixture",
        OTHER: "unrelated",
        OPENCLAW_TIMEOUTS: JSON.stringify({
          "desktop.readiness": 95000,
          "desktop.x11-probe": 0,
          "desktop.invoke": 600,
          unrelated: 22,
        }),
        NODE_OPTIONS: "unrelated",
        GDK_BACKEND: "wayland",
      },
    });
    expect(env.OPENCLAW_TIMEOUTS).toBe(JSON.stringify({ "desktop.readiness": 95000 }));
    expect(env.OTHER).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.OPENCLAW_PROFILE).toBe("fixture");
    const controller = new AbortController();
    const options = {
      title: "fixture",
      field: "input",
      signal: controller.signal,
      assertCurrent: vi.fn(),
    };
    const close = vi.fn(async () => {});
    const open = vi.fn(() => ({ close }));
    const original = process.argv;
    try {
      process.argv = launch.argv;
      await expect(openNativeReadinessWindow(options, open)).rejects.toThrow("prepared Gateway");
      for (const [key, value] of Object.entries(env)) {
        vi.stubEnv(key, value);
      }
      process.argv = [...launch.argv, "--desktop-login=other"];
      await expect(openNativeReadinessWindow(options, open)).rejects.toThrow("prepared Gateway");
      process.argv = argv;
      const proof = await openNativeReadinessWindow(options, open);
      expect(open).toHaveBeenCalledWith({
        title: "fixture",
        field: "input",
        env: expect.objectContaining({
          DISPLAY: ":3",
          GDK_BACKEND: "x11",
          XAUTHORITY: env.XAUTHORITY,
        }),
      });
      expect(open).not.toHaveBeenCalledWith(
        expect.objectContaining({ env: expect.objectContaining({ OPENCLAW_PROFILE: "fixture" }) }),
      );
      controller.abort();
      await Promise.resolve();
      expect(close).toHaveBeenCalledTimes(1);
      await proof.close();
      expect(close).toHaveBeenCalledTimes(1);
      replies.ActiveSession = "c2";
      await expect(
        openNativeReadinessWindow({ ...options, signal: new AbortController().signal }, open),
      ).rejects.toThrow("login changed");
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      process.argv = original;
    }
  });

  it.each(["linux", "win32"])(
    "keeps approved external config includes for %s workers",
    async (platform) => {
      await withTempDir("desktop-include-", async (root) => {
        const shared = path.join(root, "shared");
        const config = path.join(root, "profile", "openclaw.json");
        await fs.mkdir(shared);
        await fs.mkdir(path.dirname(config));
        const parsed = { $include: "../shared/gateway.json" };
        const expected = { gateway: { mode: "local" } };
        await fs.writeFile(path.join(shared, "gateway.json"), JSON.stringify(expected));
        const resolve = (env: NodeJS.ProcessEnv) =>
          resolveConfigIncludesForRead(parsed, config, normalizeConfigIoDeps({ env }));
        const env = { OPENCLAW_CONFIG_PATH: config, OPENCLAW_INCLUDE_ROOTS: shared };
        expect(resolve(env)).toEqual(expected);
        expect(() => resolve({})).toThrow("Include path escapes config directory");
        const input = { ...launch, env };
        if (platform === "linux") {
          fixture();
          expect(resolve((await prepareNativeComputerLaunch(input)).env)).toEqual(expected);
        } else {
          vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
          const { argv } = await windowsRelayPlan(input);
          const script = Buffer.from(argv.at(-1) ?? "", "base64").toString("utf16le");
          expect(resolve(windowsLaunchData(script).profile)).toEqual(expected);
        }
      });
    },
  );

  it("offers Xorg or skip without probing Wayland even with a display available", async () => {
    const { seat, query } = fixture();
    seat.Type = "wayland";
    await expect(prepareNativeComputerLaunch(launch)).rejects.toThrow(/Wayland.*Xorg.*skip/u);
    expect(query.mock.calls.map(([command]) => command)).toEqual([
      "/usr/bin/loginctl",
      "/usr/bin/loginctl",
    ]);
  });

  it("rejects a seat switch during preparation", async () => {
    const { query } = fixture();
    query.mockResolvedValueOnce({ stdout: "c0", stderr: "" });
    await expect(prepareNativeComputerLaunch(launch)).rejects.toThrow("Sign in locally");
  });

  it("does not start discovery after disable", async () => {
    const { query } = fixture();
    await expect(prepareNativeComputerLaunch(launch, AbortSignal.abort())).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(query).not.toHaveBeenCalled();
  });
});

it.each([undefined, 250, 30_000])("bounds Windows identity verification (%s)", async (ms) => {
  const { computerBinding } = await import("./computer-consent.js");
  vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "desktop.windows-identity": ms }));
  vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
  const run = vi.spyOn(commands, "runExec").mockResolvedValue({ stdout: "", stderr: "" });
  expect(await withMockedWindowsPlatform(() => computerBinding())).toBeNull();
  expect(run.mock.calls[0]?.[2]).toMatchObject({ timeoutMs: ms ?? 10000 });
});

it.each([undefined, 250, 30_000])(
  "passes Windows relay budgets through launch and confirmed cleanup (%s)",
  async (ms) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify(
        ms === undefined
          ? {}
          : {
              "desktop.windows-console": ms,
              "desktop.windows-cleanup": ms + 1,
              "desktop.windows-connect": ms + 2,
              "desktop.windows-accept": ms + 3,
              "desktop.windows-drain": ms + 4,
              "desktop.windows-exit": ms + 5,
            },
      ),
    );
    vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
    const run = vi
      .spyOn(commands, "runExec")
      .mockResolvedValueOnce({ stdout: "relay", stderr: "" })
      .mockResolvedValue({ stdout: "", stderr: "" });
    const plan = await prepareWindowsComputerLaunch(launch);
    const script = Buffer.from(plan.argv.at(-1) ?? "", "base64").toString("utf16le");
    expect(script).toContain(`$pipe.Connect(${ms === undefined ? 10000 : ms + 2})`);
    expect(script).toContain(`WaitOne(${ms === undefined ? 20000 : ms + 3})`);
    expect(script).toContain(`$receive.Wait(${ms === undefined ? 10000 : ms + 4})`);
    expect(script).toContain(`$worker.WaitForExit(${ms === undefined ? 5000 : ms + 5})`);
    await plan.cleanup?.();
    expect(run.mock.calls.map((call) => call[2])).toMatchObject([
      { timeoutMs: ms ?? 10000 },
      { timeoutMs: ms === undefined ? 10000 : ms + 1 },
    ]);
  },
);

it("finishes a same-console launch without Task Scheduler", async () => {
  vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
  const runner = vi.spyOn(commands, "runExec").mockImplementation(async (_, args) => {
    const script = Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le");
    if (script.includes("Schedule.Service")) {
      throw new Error("Scheduler unavailable");
    }
    return { stdout: "direct", stderr: "" };
  });
  const plan = await withMockedWindowsPlatform(() => prepareNativeComputerLaunch(launch));
  await plan.cleanup?.();
  const script = Buffer.from(plan.argv.at(-1) ?? "", "base64").toString("utf16le");
  expect(script).not.toContain("RegisterTaskDefinition");
  expect(script).toContain("$current -ne $console");
  expect(runner).toHaveBeenCalledOnce();
});

it("does not prepare a worker when the Windows launch route is unknown", async () => {
  vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
  vi.spyOn(commands, "runExec").mockResolvedValue({ stdout: "", stderr: "" });
  await expect(prepareWindowsComputerLaunch(launch)).rejects.toThrow("Could not verify");
});

it("anchors Windows task paths before the worker changes directory", async () => {
  vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
  const env = {
    HOME: "account",
    OPENCLAW_HOME: "~/Gateway Home",
    OPENCLAW_STATE_DIR: "state",
    OPENCLAW_CONFIG_PATH: "config/openclaw.json",
    OPENCLAW_INCLUDE_ROOTS: ["shared", "~/extra"].join(path.delimiter),
  };
  const { argv } = await windowsRelayPlan({ argv: launch.argv, env });
  const script = Buffer.from(argv.at(-1) ?? "", "base64").toString("utf16le");
  expect(windowsLaunchData(script).profile).toEqual({
    HOME: path.resolve("account"),
    OPENCLAW_HOME: path.resolve("account", "Gateway Home"),
    OPENCLAW_STATE_DIR: path.resolve("state"),
    OPENCLAW_CONFIG_PATH: path.resolve("config", "openclaw.json"),
    OPENCLAW_INCLUDE_ROOTS: [
      path.resolve("shared"),
      path.resolve("account", "Gateway Home", "extra"),
    ].join(path.delimiter),
  });
});

it("does not split one Windows include directory into multiple grants", async () => {
  vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
  const env = { HOME: path.resolve(`one${path.delimiter}two`), OPENCLAW_INCLUDE_ROOTS: "~/shared" };
  await expect(windowsRelayPlan({ argv: launch.argv, env })).rejects.toThrow("path list separator");
});

it("resolves the Gateway home rather than the Windows worker account directory", async () => {
  vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
  const env = { HOME: path.resolve("Gateway Home"), USERPROFILE: path.resolve("User Profile") };
  const { argv } = await windowsRelayPlan({ argv: launch.argv, env });
  const script = Buffer.from(argv.at(-1) ?? "", "base64").toString("utf16le");
  const worker = { USERPROFILE: env.USERPROFILE, ...windowsLaunchData(script).profile };
  expect(resolveStateDir(worker)).toBe(resolveStateDir(env));
  expect(resolveConfigPath(worker)).toBe(resolveConfigPath(env));
});

it("keeps Windows worker paths and profile selection as data, not shell text or a copy of the Gateway environment", async () => {
  vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
  const plan = await windowsRelayPlan({
    argv: ["C:\\Program Files\\node.exe", "C:\\it's $(a) worker.js"],
    env: { OPENCLAW_PROFILE: "fixture", OTHER: "unrelated" },
  });
  const { argv } = plan;
  expect(plan.env).toEqual({});
  const script = Buffer.from(argv.at(-1) ?? "", "base64").toString("utf16le");
  expect(script).not.toContain("$(a)");
  expect(script).toContain("--desktop-login=$current");
  const completion = script.indexOf("$pipe.WriteByte(0)");
  expect(completion).toBeGreaterThan(script.indexOf("$worker.Dispose()"));
  expect(script.slice(0, completion)).toContain("$worker.ExitCode -ne 0");
  expect(script).toContain("[Desktop]::Relay($pipe, $sink)");
  expect(windowsLaunchData(script)).toEqual({
    exe: "C:\\Program Files\\node.exe",
    args: '"C:\\it\'s $(a) worker.js"',
    profile: { OPENCLAW_PROFILE: "fixture" },
  });
  expect(argv.join(" ").length).toBeLessThan(32767);
  const task = /OpenClaw-Computer-[a-f0-9-]+/u.exec(script)?.[0];
  expect(task).toBeTruthy();
  const runner = vi.spyOn(commands, "runExec").mockResolvedValue({ stdout: "", stderr: "" });
  await plan.cleanup?.();
  const cleanup = Buffer.from(runner.mock.calls[0]?.[1].at(-1) ?? "", "base64").toString("utf16le");
  expect(cleanup).toContain("DeleteTask('" + task + "', 0)");
  const owner = /RegistrationInfo.Description = '([a-f0-9-]+)'/u.exec(script)?.[1];
  expect(owner).toBeTruthy();
  expect(cleanup).toContain("RegistrationInfo.Description -ne '" + owner + "'");
  expect(cleanup).toContain(
    "Principal.UserId -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  );
  expect(cleanup).not.toContain("unrelated");
  runner.mockRejectedValueOnce(new Error("Scheduler unavailable"));
  await expect(plan.cleanup?.()).rejects.toThrow("Could not confirm");
  await plan.cleanup?.();
  expect(runner.mock.calls[2]?.[1]).toEqual(runner.mock.calls[0]?.[1]);
});

it.runIf(process.platform === "win32")(
  "delivers separate check, start and stop commands before Windows stdin closes",
  async () => {
    const { argv, env } = await windowsRelayPlan({
      argv: ["node.exe", "worker.js"],
      env: process.env,
    });
    const script = Buffer.from(argv.at(-1) ?? "", "base64").toString("utf16le");
    const probe = script.slice(script.indexOf("Add-Type"), script.indexOf("$console ="));
    const send = script
      .split("\n")
      .find((line) => line.includes("$worker.StandardInput.BaseStream"));
    expect(send).toBeDefined();
    const echo = buildEncodedPowerShellArgs(
      `while ($null -ne ($line = [Console]::ReadLine())) { [Console]::WriteLine($line); if ($line -eq '{"type":"stop"}') { exit 0 } }`,
    ).join(" ");
    const fixture = `
$ErrorActionPreference = 'Stop'
${probe}
foreach ($first in @('{"type":"check"}', '{"type":"start","pluginIds":["cua-computer"]}')) {
  if ($first -eq '{"type":"check"}') {
    $writer = [IO.Pipes.AnonymousPipeServerStream]::new('Out')
    $source = [IO.Pipes.AnonymousPipeClientStream]::new('In', $writer.GetClientHandleAsString())
  } else {
    $name = [Guid]::NewGuid().ToString()
    $writer = [IO.Pipes.NamedPipeServerStream]::new($name, 'InOut', 1, 'Byte', 'Asynchronous')
    $source = [IO.Pipes.NamedPipeClientStream]::new('.', $name, 'InOut', 'Asynchronous')
    $pending = $writer.BeginWaitForConnection($null, $null)
    $source.Connect(2000)
    $writer.EndWaitForConnection($pending)
  }
  $start = [Diagnostics.ProcessStartInfo]::new([Diagnostics.Process]::GetCurrentProcess().MainModule.FileName, '${echo}')
  $start.UseShellExecute = $false
  $start.RedirectStandardInput = $start.RedirectStandardOutput = $true
  $worker = [Diagnostics.Process]::Start($start)
  try {
    ${send}
    foreach ($line in @($first, '{"type":"stop"}')) {
      $bytes = [Text.Encoding]::UTF8.GetBytes($line + [char]10)
      $writer.Write($bytes, 0, $bytes.Length)
      $reply = $worker.StandardOutput.ReadLineAsync()
      if (!$reply.Wait(5000) -or $reply.Result -cne $line) { throw 'Command blocked or changed' }
    }
    if (!$worker.WaitForExit(5000) -or $worker.ExitCode -ne 0) { throw 'Bad stop' }
  } finally {
    $writer.Dispose()
    $source.Dispose()
    if (!$worker.HasExited) { $worker.Kill() }
    $worker.Dispose()
  }
}
'confirmed'
`;
    const result = await commands.runExec(argv[0]!, buildEncodedPowerShellArgs(fixture), {
      baseEnv: env,
      timeoutMs: 25000,
      logOutput: false,
    });
    expect(result.stdout.trim()).toBe("confirmed");
  },
  30000,
);

it.runIf(process.platform === "win32")(
  "forwards checked but requires a final console acknowledgment",
  async () => {
    const { argv, env } = await windowsRelayPlan({
      argv: ["node.exe", "worker.js"],
      env: process.env,
    });
    const script = Buffer.from(argv.at(-1) ?? "", "base64").toString("utf16le");
    const probe = script.slice(script.indexOf("Add-Type"), script.indexOf("$console ="));
    const fixture = `
$ErrorActionPreference = 'Stop'
${probe}
$checked = [Text.Encoding]::UTF8.GetBytes('{"type":"checked"}' + [char]10)
foreach ($tail in @('', 'AA==', 'AAE=')) {
  $sink = [IO.MemoryStream]::new()
  $pipe = [IO.MemoryStream]::new([byte[]]($checked + [Convert]::FromBase64String($tail)))
  $receive = [Desktop]::Relay($pipe, $sink)
  try { $receive.GetAwaiter().GetResult() | Out-Null } catch { if (!$receive.IsFaulted) { throw } }
  if ($receive.IsFaulted -ne ($tail -ne 'AA==')) { throw 'Wrong completion' }
  if ([Convert]::ToBase64String($sink.ToArray()) -ne [Convert]::ToBase64String($checked)) { throw 'Corrupt output' }
}
'confirmed'
`;
    const result = await commands.runExec(argv[0]!, buildEncodedPowerShellArgs(fixture), {
      baseEnv: env,
      timeoutMs: 10000,
      logOutput: false,
    });
    expect(result.stdout.trim()).toBe("confirmed");
  },
  15000,
);

it.runIf(process.platform === "win32")(
  "distinguishes a refused Windows task launch from a lost RunEx reply",
  async () => {
    const { argv, env } = await windowsRelayPlan({ argv: launch.argv, env: process.env });
    const script = Buffer.from(argv.at(-1) ?? "", "base64").toString("utf16le");
    const request = script.slice(
      script.indexOf("$requested = $true"),
      script.indexOf("if (!$pending.AsyncWaitHandle"),
    );
    const fixture = `
$ErrorActionPreference = 'Stop'
$registered = [pscustomobject]@{}
$registered | Add-Member ScriptMethod RunEx { throw [Runtime.InteropServices.COMException]::new('fixture', $code) }
foreach ($code in @(0x80041320, 0x80041326, 0x80041328, 0x800706BE)) {
  try { ${request} } catch { [Console]::WriteLine($requested) }
}
`;
    const result = await commands.runExec(argv[0]!, buildEncodedPowerShellArgs(fixture), {
      baseEnv: env,
      timeoutMs: 10000,
      logOutput: false,
    });
    expect(result.stdout.trim().split(/\s+/u)).toEqual(["False", "False", "False", "True"]);
  },
  15000,
);

it("keeps a lost relay without a worker PID blocked and explains recovery", async () => {
  vi.resetModules();
  try {
    const windows = await import("./windows-computer-launch.js");
    vi.spyOn(
      await import("../../infra/windows-install-roots.js"),
      "getWindowsPowerShellExePath",
    ).mockReturnValue("powershell.exe");
    const run = vi
      .spyOn(await import("../../process/exec.js"), "runExec")
      .mockResolvedValueOnce({ stdout: "relay", stderr: "" })
      .mockResolvedValue({ stdout: "", stderr: "" });
    const plan = await windows.prepareWindowsComputerLaunch(launch);
    const recovery = {
      reason: "windowsCleanupUnconfirmed",
      message: expect.stringContaining("restart the Gateway"),
    };
    await expect(plan.cleanup?.({ acknowledged: false })).rejects.toMatchObject(recovery);
    const { checkNativeGatewayDesktop } = await import("./computer-process.js");
    await expect(
      withMockedWindowsPlatform(() =>
        checkNativeGatewayDesktop({
          signal: new AbortController().signal,
          assertCurrent: vi.fn(),
          update: vi.fn(),
        }),
      ),
    ).rejects.toMatchObject(recovery);
    expect(run).toHaveBeenCalledTimes(3);
  } finally {
    vi.resetModules();
  }
});

it("does not release a lost relay on missing registration without worker exit proof", async () => {
  vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
  const plan = await windowsRelayPlan(launch);
  const normal = await windowsRelayPlan(launch);
  vi.spyOn(commands, "runExec").mockResolvedValue({ stdout: "", stderr: "" });
  const exited = vi.spyOn(processes, "isWindowsProcessDefinitelyExited").mockReturnValue(false);
  const lost = { acknowledged: false, workerPid: 42 };
  await expect(plan.cleanup?.(lost)).rejects.toThrow("Could not confirm");
  expect(exited).toHaveBeenCalledWith(42);
  await expect(prepareWindowsComputerLaunch(launch)).rejects.toThrow("Could not confirm");
  exited.mockReturnValue(true);
  await expect(plan.cleanup?.(lost)).resolves.toBeUndefined();
  await expect(normal.cleanup?.({ acknowledged: true })).resolves.toBeUndefined();
  expect(exited).toHaveBeenCalledTimes(3);
});

it.each(["cancel", "timeout", "exit", "empty", "invalid", "uncertain cleanup"])(
  "checks the live Windows login on every request and retires on %s",
  async (fault) => {
    vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
    const deadline = new AbortController();
    const cancel = new AbortController();
    const waiting = createDeferredCore();
    let reply: (chunk: string) => void = () => {
      throw new Error("No reader");
    };
    let exit: () => void = () => {
      throw new Error("No exit handler");
    };
    let count = 0;
    const kill = vi.fn();
    const spawn = vi.spyOn(stdio, "createOwnedStdioProcess").mockResolvedValue({
      stdin: {
        end() {},
        write(data) {
          expect(data).toBe("1");
          if (++count <= 2) {
            reply("1");
          } else {
            waiting.resolve();
          }
        },
      },
      supportsRawOutput: true,
      onStdout(listener) {
        reply = listener;
      },
      onStderr() {},
      onError() {},
      onExit(listener) {
        exit = () => listener(1, null);
      },
      wait: async () => ({ code: 1, signal: null }),
      waitForExtinction: async () =>
        fault === "uncertain cleanup"
          ? { status: "uncertain", reason: "job-unavailable" }
          : { status: "confirmed" },
      kill,
      dispose() {},
    });
    const probe = createWindowsLoginProbe({}, "7.123456789012345678");
    await Promise.all([probe.check(), probe.check()]);
    const timeoutMs = fault === "timeout" ? 2345 : 10000;
    if (fault === "timeout") {
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "desktop.windows-console": timeoutMs }));
    }
    const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const third = probe.check(cancel.signal);
    await waiting.promise;
    expect(timer).toHaveBeenCalledWith(timeoutMs);
    if (fault === "cancel") {
      cancel.abort();
    } else if (fault === "timeout") {
      deadline.abort();
    } else if (fault === "exit") {
      exit();
    } else {
      reply(fault === "empty" ? "" : "11");
    }
    reply("1");
    await expect(third).rejects.toThrow();
    expect(kill).toHaveBeenCalledOnce();
    await expect(probe.check()).rejects.toThrow("signed-in");
    expect(count).toBe(3);
    expect(spawn).toHaveBeenCalledOnce();
    const script = Buffer.from(spawn.mock.calls[0]?.[0].argv.at(-1) ?? "", "base64").toString(
      "utf16le",
    );
    const [prepare, loop] = script.split("while ($reader.ReadByte() -eq 49)");
    expect(prepare).toContain("Add-Type");
    expect(loop).not.toContain("Add-Type");
    expect(loop).toContain("WTSGetActiveConsoleSessionId()");
    expect(loop).toContain("OwnsConsole($console)");
    expect(loop).toContain(
      "$current -eq 7 -and $current -eq $console -and [Environment]::UserInteractive -and [Desktop]::Unlocked() -and [Desktop]::Login($current) -eq 123456789012345678L",
    );
    if (fault === "uncertain cleanup") {
      await expect(probe.close()).rejects.toThrow("not confirmed");
    } else {
      await probe.close();
    }
    expect(kill).toHaveBeenCalledOnce();
  },
);

it("rejects a Windows proof outside the worker console or after a console switch", async () => {
  vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
  const runner = vi.spyOn(commands, "runExec").mockResolvedValue({ stdout: "", stderr: "" });
  await expect(assertWindowsComputerSession({}, undefined)).rejects.toThrow("signed-in");
  expect(runner).not.toHaveBeenCalled();
  const env = { OTHER: "unrelated" };
  await expect(assertWindowsComputerSession(env, "2")).rejects.toThrow("signed-in");
  runner.mockResolvedValue({ stdout: "active\r\n", stderr: "" });
  await expect(assertWindowsComputerSession(env, "2")).resolves.toBeUndefined();
  expect(runner.mock.calls[0]?.[2]).toMatchObject({ baseEnv: {}, logOutput: false });
});
