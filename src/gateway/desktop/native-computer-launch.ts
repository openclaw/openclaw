import { resolveDiagnosticProcessEnv } from "../../infra/process-env.js";
import { runExec } from "../../process/exec.js";
import type { NativeComputerLaunch, PreparedComputerLaunch } from "./computer-launch.js";
import {
  assertWindowsComputerSession,
  prepareWindowsComputerLaunch,
} from "./windows-computer-launch.js";

function unavailable(message: string): never {
  throw new Error(`COMPUTER_DRIVER_UNAVAILABLE: ${message}`);
}

export async function openNativeReadinessWindow<T extends { close(): Promise<void> }>(
  options: { title: string; field: string; signal: AbortSignal; assertCurrent(): void },
  open: (input: { title: string; field: string; env: NodeJS.ProcessEnv }) => T,
) {
  const { title, field, signal } = options;
  const env = await nativeReadinessWindowEnv(process.env, signal);
  signal.throwIfAborted();
  options.assertCurrent();
  const fixture = open({ title, field, env });
  let closing: Promise<void> | undefined;
  const close = () => {
    signal.removeEventListener("abort", cancel);
    return (closing ??= Promise.resolve().then(() => fixture.close()));
  };
  const cancel = () => {
    void close().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) {
    cancel();
  }
  return { ...fixture, close };
}

async function nativeReadinessWindowEnv(
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<NodeJS.ProcessEnv> {
  signal?.throwIfAborted();
  const login = process.argv
    .find((arg) => arg.startsWith("--desktop-login="))
    ?.slice("--desktop-login=".length);
  if (process.platform === "win32") {
    await assertWindowsComputerSession(env, login, signal);
    return resolveDiagnosticProcessEnv(env);
  }
  if (process.platform !== "linux" || !login || login !== env.XDG_SESSION_ID) {
    unavailable("Run the check inside the prepared Gateway desktop worker.");
  }
  const current = await linuxDesktop(env, signal);
  if (
    current.XDG_SESSION_ID !== login ||
    current.DISPLAY !== env.DISPLAY ||
    current.XAUTHORITY !== env.XAUTHORITY
  ) {
    unavailable("The Gateway desktop login changed. Retry the desktop check.");
  }
  return {
    ...resolveDiagnosticProcessEnv(env),
    DISPLAY: env.DISPLAY,
    XAUTHORITY: env.XAUTHORITY,
    XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
    XDG_SESSION_TYPE: "x11",
    DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS,
    GDK_BACKEND: "x11",
  };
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
    ...resolveDiagnosticProcessEnv(env),
    GDK_BACKEND: "x11",
    ...bus,
    XDG_SESSION_ID: id,
    XDG_SESSION_TYPE: session.Type,
  };
  for (const key of [
    "OPENCLAW_HOME",
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_PROFILE",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
  ]) {
    if (env[key]) {
      desktop[key] = env[key];
    }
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
    unavailable(
      "Wayland portals are present, but the bundled driver cannot verify a screen and input grant for this login through the desktop check. Sign out, choose an Xorg session on the Gateway computer and retry, or skip desktop control.",
    );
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
): Promise<PreparedComputerLaunch> {
  signal?.throwIfAborted();
  if (process.platform === "linux") {
    const env = await linuxDesktop(launch.env, signal);
    return { argv: [...launch.argv, `--desktop-login=${env.XDG_SESSION_ID}`], env };
  }
  if (process.platform === "win32") {
    return prepareWindowsComputerLaunch(launch);
  }
  return unavailable("This launch adapter requires Windows or Linux.");
}
