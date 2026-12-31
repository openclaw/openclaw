import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normalizeConfigIoDeps,
  resolveConfigIncludesForRead,
} from "../../config/io.read-helpers.js";
import * as commands from "../../process/exec.js";
import { getProcessSupervisor } from "../../process/supervisor/index.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withTempDir } from "../../test-utils/temp-dir.js";
import { computerCapabilities, runExit } from "./computer.test-support.js";
import {
  supportsGatewayDesktop,
  openNativeReadinessWindow,
  prepareNativeComputerLaunch,
} from "./native-computer-launch.js";

const launch = {
  argv: ["node", "worker.js"],
  env: { DISPLAY: ":99", WAYLAND_DISPLAY: "wayland-9", XAUTHORITY: "/stale", WAYLAND_SOCKET: "4" },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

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

  it("keeps approved external config includes for Linux workers", async () => {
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
      fixture();
      expect(resolve((await prepareNativeComputerLaunch(input)).env)).toEqual(expected);
    });
  });

  it("discovers a locked X11 seat without granting access or reusing a stale result", async () => {
    const { seat, replies, query } = fixture();
    seat.LockedHint = "yes";
    expect(await Promise.all([supportsGatewayDesktop(), supportsGatewayDesktop()])).toEqual([
      true,
      true,
    ]);
    expect(query.mock.calls.filter(([, args]) => args[0] === "show-session")).toHaveLength(1);
    await expect(prepareNativeComputerLaunch(launch)).rejects.toThrow("locked");
    seat.Type = "wayland";
    expect(await supportsGatewayDesktop()).toBe(false);
    seat.Type = "x11";
    replies.ActiveSession = "";
    expect(await supportsGatewayDesktop()).toBe(false);
  });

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
