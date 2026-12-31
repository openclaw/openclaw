import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { resolveDiagnosticProcessEnv } from "../../infra/process-env.js";
import { runExec } from "../../process/exec.js";
import {
  computerWorkerProfileEnv,
  type NativeComputerLaunch,
  type PreparedComputerLaunch,
} from "./computer-launch.js";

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

export function desktopLogin() {
  return process.argv
    .find((arg) => arg.startsWith("--desktop-login="))
    ?.slice("--desktop-login=".length);
}

async function nativeReadinessWindowEnv(
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<NodeJS.ProcessEnv> {
  signal?.throwIfAborted();
  const login = desktopLogin();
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

const lockUnknown =
  "OpenClaw can't verify that the Gateway desktop is unlocked. Check that the desktop's screen locker is running in this login, then try again.";
const locked =
  "The Gateway screen is locked or its screen saver is active. Unlock the desktop and try again.";

export function linuxLockGuidance(message: string) {
  return [locked, lockUnknown].find((text) => message === `COMPUTER_DRIVER_UNAVAILABLE: ${text}`);
}

function linuxScreenSaver(desktop: string | undefined) {
  switch (desktop?.toLowerCase()) {
    case "xfce":
    case "xubuntu":
      return "org.xfce.ScreenSaver";
    case "gnome":
    case "gnome-xorg":
    case "gnome-classic":
    case "ubuntu":
    case "ubuntu-xorg":
      return "org.gnome.ScreenSaver";
    case "plasma":
    case "plasmax11":
    case "plasma-x11":
      return "org.freedesktop.ScreenSaver";
    case "cinnamon":
    case "cinnamon2d":
      return "org.cinnamon.ScreenSaver";
    case "mate":
      return "org.mate.ScreenSaver";
    default:
      return unavailable(lockUnknown);
  }
}

async function linuxLogin(signal?: AbortSignal, boundId?: string, discovery = false) {
  const uid = process.getuid?.();
  const runtime = `/run/user/${uid}`;
  const bus = { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` };
  const query = async (command: string, ...args: string[]) => {
    try {
      const result = await runExec(`/usr/bin/${command}`, args, {
        baseEnv: { PATH: "/usr/bin:/bin", ...bus },
        timeoutMs: resolveTimeoutMs("desktop.linux-session", 5_000),
        maxBuffer: command === "busctl" ? 256 * 1024 : 8192,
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
  const activeSession = () =>
    query("loginctl", "show-seat", "seat0", "-p", "ActiveSession", "--value");
  const id = boundId ?? (await activeSession());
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
    ...[
      "User",
      "Class",
      "Type",
      "Active",
      "Remote",
      "LockedHint",
      "Seat",
      "Display",
      "Desktop",
    ].flatMap((key) => ["-p", key]),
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
    session.Remote !== "no"
  ) {
    unavailable(login);
  }
  if (!discovery && session.LockedHint !== "no") {
    unavailable(session.LockedHint === "yes" ? locked : lockUnknown);
  }
  const assertUnlocked = async () => {
    const service = linuxScreenSaver(session.Desktop);
    const listing = await query("busctl", "--user", "--acquired", "--json=short", "list");
    let names: unknown;
    try {
      names = JSON.parse(listing ?? "null");
    } catch {
      unavailable(lockUnknown);
    }
    const owner: unknown = Array.isArray(names)
      ? names.find((entry: unknown) => isRecord(entry) && entry.name === service)
      : undefined;
    const active =
      isRecord(owner) &&
      owner.session === id &&
      typeof owner.connection === "string" &&
      /^:\d+\.\d+$/u.test(owner.connection)
        ? await query(
            "busctl",
            "--user",
            "--auto-start=no",
            "call",
            owner.connection,
            `/${service.replaceAll(".", "/")}`,
            service,
            "GetActive",
          )
        : undefined;
    if ((await activeSession()) !== id) {
      unavailable(login);
    }
    if (active !== "b false") {
      unavailable(active === "b true" ? locked : lockUnknown);
    }
    signal?.throwIfAborted();
  };
  return { id, bus, query, login, session, assertUnlocked };
}

let discovering: Promise<boolean> | undefined;

export function supportsGatewayDesktop(): Promise<boolean> {
  if (process.platform !== "linux" || !process.getuid?.()) {
    return Promise.resolve(false);
  }
  return (discovering ??= (async () => {
    const signal = AbortSignal.timeout(resolveTimeoutMs("desktop.linux-session", 5_000));
    try {
      const { session, query, id } = await linuxLogin(signal, undefined, true);
      const number =
        session.Type === "x11" && /^:([0-9]+)(?:\.0)?$/u.exec(session.Display ?? "")?.[1];
      return Boolean(
        number &&
        (await query("test", "-S", "/tmp/.X11-unix/X" + number)) !== undefined &&
        (await query("loginctl", "show-seat", "seat0", "-p", "ActiveSession", "--value")) === id,
      );
    } catch {
      return false;
    } finally {
      discovering = undefined;
    }
  })());
}

async function linuxDesktop(env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const { id, bus, query, login, session, assertUnlocked } = await linuxLogin(signal);
  const desktop: NodeJS.ProcessEnv & { XDG_SESSION_ID: string } = {
    ...resolveDiagnosticProcessEnv(env),
    ...computerWorkerProfileEnv(env),
    GDK_BACKEND: "x11",
    ...bus,
    XDG_SESSION_ID: id,
    XDG_SESSION_TYPE: session.Type,
  };
  for (const key of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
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
    const number = display && /^:([0-9]+)(?:\.0)?$/u.exec(display)?.[1];
    if (!number || !(await socket(`/tmp/.X11-unix/X${number}`))) {
      unavailable(
        "No local X11 display for this login. Sign in to an Xorg desktop on the Gateway computer and retry.",
      );
    }
    desktop.DISPLAY = display;
    const authority = await managerValue("XAUTHORITY");
    if (authority?.startsWith("/") && !authority.includes("\n")) {
      desktop.XAUTHORITY = authority;
    }
    if ((await query("test", "-x", "/usr/bin/xdpyinfo")) !== undefined) {
      const info = await runExec("/usr/bin/xdpyinfo", ["-queryExtensions"], {
        baseEnv: { DISPLAY: display, XAUTHORITY: desktop.XAUTHORITY, HOME: env.HOME },
        timeoutMs: resolveTimeoutMs("desktop.x11-probe", 5_000),
        maxBuffer: 256 * 1024,
        logOutput: false,
        signal,
      }).catch(() => undefined);
      signal?.throwIfAborted();
      if (!info || !/^\s*XTEST\b/mu.test(info.stdout)) {
        unavailable(
          "The Gateway user cannot open this X11 display with XTEST. Check that the signed-in Xorg session makes XAUTHORITY available to the systemd user manager or uses ~/.Xauthority, enable XTEST and retry.",
        );
      }
    }
  } else if (session.Type === "wayland") {
    unavailable(
      "Wayland is not supported for desktop control. Sign in to an Xorg session on the Gateway computer if available, or skip desktop control and finish setup.",
    );
  } else {
    unavailable(login);
  }
  await assertUnlocked();
  return desktop;
}

export function linuxLoginCheck(id: string | undefined, env: NodeJS.ProcessEnv) {
  const display = env.DISPLAY;
  if (!id || id !== env.XDG_SESSION_ID || !display) {
    unavailable(lockUnknown);
  }
  return async (signal?: AbortSignal) => {
    const { session, login, assertUnlocked } = await linuxLogin(signal, id);
    if (session.Type !== "x11" || session.Display !== display) {
      unavailable(login);
    }
    await assertUnlocked();
  };
}

export async function prepareNativeComputerLaunch(
  launch: NativeComputerLaunch,
  signal?: AbortSignal,
): Promise<PreparedComputerLaunch> {
  signal?.throwIfAborted();
  if (process.platform === "linux") {
    const env = await linuxDesktop(launch.env, signal);
    const id = env.XDG_SESSION_ID;
    return {
      argv: [...launch.argv, `--desktop-login=${id}`],
      env,
      assertLogin: linuxLoginCheck(id, env),
    };
  }
  return unavailable("This launch adapter requires Linux X11.");
}
