import { afterEach, describe, expect, it, vi } from "vitest";
import * as roots from "../../infra/windows-install-roots.js";
import * as commands from "../../process/exec.js";
import { prepareNativeComputerLaunch } from "./native-computer-launch.js";
import { windowsComputerArgv } from "./windows-computer-launch.js";

const launch = {
  argv: ["node", "worker.js"],
  env: { DISPLAY: ":99", WAYLAND_DISPLAY: "wayland-9", XAUTHORITY: "/stale", WAYLAND_SOCKET: "4" },
};

afterEach(() => vi.restoreAllMocks());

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
      Seat: "seat0",
      Display: ":3",
    };
    const replies: Record<string, string> = {
      ActiveSession: "c1",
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
  ])("rejects unsuitable login %o", async (change) => {
    Object.assign(fixture().seat, change);
    await expect(prepareNativeComputerLaunch(launch)).rejects.toThrow(
      "COMPUTER_DRIVER_UNAVAILABLE",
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

  it("requires a live Wayland socket and both portal capabilities, without falling back to Xwayland", async () => {
    const { seat, replies } = fixture();
    seat.Type = "wayland";
    replies.WAYLAND_DISPLAY = "wayland-1";
    await expect(prepareNativeComputerLaunch(launch)).rejects.toThrow("socket");
    replies.WAYLAND_DISPLAY = "wayland-2";
    replies.AvailableSourceTypes = "u 2";
    await expect(prepareNativeComputerLaunch(launch)).rejects.toThrow("ScreenCast");
    replies.AvailableSourceTypes = "u 3";
    replies.AvailableDeviceTypes = "u 2";
    await expect(prepareNativeComputerLaunch(launch)).rejects.toThrow("RemoteDesktop");
    replies.AvailableDeviceTypes = "u 7";
    const { env } = await prepareNativeComputerLaunch(launch);
    expect(env.WAYLAND_DISPLAY).toBe("wayland-2");
    expect(env.DISPLAY).toBeUndefined();
    expect(env.XAUTHORITY).toBeUndefined();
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

it("keeps Windows worker paths and profile selection as data, not shell text or a copy of the Gateway environment", () => {
  vi.spyOn(roots, "getWindowsPowerShellExePath").mockReturnValue("powershell.exe");
  const argv = windowsComputerArgv({
    argv: ["C:\\Program Files\\node.exe", "C:\\it's $(a) worker.js"],
    env: { OPENCLAW_PROFILE: "fixture", OTHER: "unrelated" },
  });
  const script = Buffer.from(argv.at(-1) ?? "", "base64").toString("utf16le");
  expect(script).not.toContain("$(a)");
  const data = /FromBase64String\('([^']+)'\)/u.exec(script)?.[1];
  expect(JSON.parse(Buffer.from(data ?? "", "base64").toString())).toEqual({
    exe: "C:\\Program Files\\node.exe",
    args: '"C:\\it\'s $(a) worker.js"',
    profile: { OPENCLAW_PROFILE: "fixture" },
  });
  expect(argv.join(" ").length).toBeLessThan(32767);
});
