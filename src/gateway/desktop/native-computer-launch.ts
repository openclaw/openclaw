import { runExec } from "../../process/exec.js";
import { windowsComputerArgv } from "./windows-computer-launch.js";

export type NativeComputerLaunch = { argv: string[]; env: NodeJS.ProcessEnv };

function unavailable(message: string): never {
  throw new Error(`COMPUTER_DRIVER_UNAVAILABLE: ${message}`);
}

async function linuxDesktop(env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const uid = process.getuid?.();
  const runtime = `/run/user/${uid}`;
  const bus = { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` };
  const query = async (command: string, ...args: string[]) => {
    try {
      const result = await runExec(`/usr/bin/${command}`, args, {
        baseEnv: { PATH: "/usr/bin:/bin", ...bus },
        timeoutMs: 5000,
        maxBuffer: 8192,
        logOutput: false,
        signal,
      });
      return result.stdout.trim();
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  };
  const login =
    "Sign in locally on the Gateway computer as the Gateway user, unlock the desktop and retry.";
  const id = await query("loginctl", "show-seat", "seat0", "-p", "ActiveSession", "--value");
  if (id === undefined) {
    unavailable(
      "Cannot query the local seat. Check systemd-logind and loginctl on the Gateway computer, then retry.",
    );
  }
  if (!uid || !/^[a-zA-Z0-9_]+$/u.test(id)) {
    unavailable(login);
  }
  const details = await query(
    "loginctl",
    "show-session",
    id,
    ...["User", "Class", "Type", "Active", "Remote", "LockedHint", "Seat", "Display"].flatMap(
      (key) => ["-p", key],
    ),
  );
  const session: Record<string, string> = {};
  for (const line of details?.split("\n") ?? []) {
    const [key, value] = line.split("=");
    if (key && value) {
      session[key] = value;
    }
  }
  if (
    session.User !== String(uid) ||
    session.Class !== "user" ||
    session.Seat !== "seat0" ||
    session.Active !== "yes" ||
    session.Remote !== "no" ||
    session.LockedHint !== "no"
  ) {
    unavailable(login);
  }
  const desktop: NodeJS.ProcessEnv = {
    ...env,
    ...bus,
    XDG_SESSION_ID: id,
    XDG_SESSION_TYPE: session.Type,
  };
  for (const key of [
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "WAYLAND_SOCKET",
    "XAUTHORITY",
    "SWAYSOCK",
    "HYPRLAND_INSTANCE_SIGNATURE",
    "AT_SPI_BUS_ADDRESS",
  ]) {
    delete desktop[key];
  }
  const managerValue = (name: string) =>
    query(
      "systemd-run",
      "--user",
      "--pipe",
      "--quiet",
      "--wait",
      "--collect",
      "/usr/bin/printenv",
      name,
    );
  const socket = async (path: string) => (await query("test", "-S", path)) !== undefined;
  if (session.Type === "x11") {
    const display = session.Display;
    if (
      !display ||
      !/^:[0-9]+$/u.test(display) ||
      !(await socket(`/tmp/.X11-unix/X${display.slice(1)}`))
    ) {
      unavailable(
        "No local X11 display for this login. Sign in to an Xorg desktop on the Gateway computer and retry.",
      );
    }
    desktop.DISPLAY = display;
    const authority =
      (await managerValue("XAUTHORITY")) ||
      (env.XDG_SESSION_ID === id && env.DISPLAY === display ? env.XAUTHORITY : undefined);
    if (authority?.startsWith("/") && !authority.includes("\n")) {
      desktop.XAUTHORITY = authority;
    }
    if ((await query("test", "-x", "/usr/bin/xdpyinfo")) !== undefined) {
      const info = await runExec("/usr/bin/xdpyinfo", ["-queryExtensions"], {
        baseEnv: { DISPLAY: display, XAUTHORITY: desktop.XAUTHORITY, HOME: env.HOME },
        timeoutMs: 5000,
        maxBuffer: 256 * 1024,
        logOutput: false,
        signal,
      }).catch(() => undefined);
      signal?.throwIfAborted();
      if (!info || !/^\s*XTEST\b/mu.test(info.stdout)) {
        unavailable(
          "The Gateway user cannot open this X11 display with XTEST. Sign in to a local Xorg desktop with input enabled and retry.",
        );
      }
    }
  } else if (session.Type === "wayland") {
    const display = await managerValue("WAYLAND_DISPLAY");
    if (
      !display ||
      !/^wayland-[0-9]+$/u.test(display) ||
      !(await socket(`${runtime}/${display}`))
    ) {
      unavailable(
        "No local Wayland socket for the Gateway user. Sign in again or choose an Xorg session and retry.",
      );
    }
    const portal = async (name: string, property: string, required: number) => {
      const value = await query(
        "busctl",
        "--user",
        "get-property",
        "org.freedesktop.portal.Desktop",
        "/org/freedesktop/portal/desktop",
        `org.freedesktop.portal.${name}`,
        property,
      );
      const flags = Number(/^u (\d+)$/u.exec(value ?? "")?.[1]);
      if ((flags & required) !== required) {
        unavailable(
          `The Wayland ${name} portal cannot provide desktop sharing with keyboard and pointer control. Use a desktop with both portals or sign in with Xorg and retry.`,
        );
      }
    };
    await portal("ScreenCast", "AvailableSourceTypes", 1);
    await portal("RemoteDesktop", "AvailableDeviceTypes", 3);
    desktop.WAYLAND_DISPLAY = display;
  } else {
    unavailable(login);
  }
  if ((await query("loginctl", "show-seat", "seat0", "-p", "ActiveSession", "--value")) !== id) {
    unavailable(login);
  }
  signal?.throwIfAborted();
  return desktop;
}

export async function prepareNativeComputerLaunch(
  launch: NativeComputerLaunch,
  signal?: AbortSignal,
): Promise<NativeComputerLaunch> {
  signal?.throwIfAborted();
  if (process.platform === "linux") {
    return { argv: launch.argv, env: await linuxDesktop(launch.env, signal) };
  }
  if (process.platform === "win32") {
    return { argv: windowsComputerArgv(launch), env: launch.env };
  }
  unavailable("This launch adapter requires Windows or Linux.");
}
