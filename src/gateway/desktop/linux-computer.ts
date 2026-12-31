import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { runExec } from "../../process/exec.js";

function unavailable(message: string): never {
  throw new Error(`COMPUTER_DRIVER_UNAVAILABLE: ${message}`);
}

const lockers: Record<string, string> = {
  xfce: "org.xfce.ScreenSaver",
  xubuntu: "org.xfce.ScreenSaver",
  gnome: "org.gnome.ScreenSaver",
  "gnome-xorg": "org.gnome.ScreenSaver",
  "gnome-classic": "org.gnome.ScreenSaver",
  ubuntu: "org.gnome.ScreenSaver",
  "ubuntu-xorg": "org.gnome.ScreenSaver",
  plasma: "org.freedesktop.ScreenSaver",
  plasmax11: "org.freedesktop.ScreenSaver",
  "plasma-x11": "org.freedesktop.ScreenSaver",
  cinnamon: "org.cinnamon.ScreenSaver",
  cinnamon2d: "org.cinnamon.ScreenSaver",
  mate: "org.mate.ScreenSaver",
};

async function localLogin(bound?: NodeJS.ProcessEnv, signal?: AbortSignal) {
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
  const login = "Sign in locally to an X11 desktop as the Gateway user and retry.";
  const active = () => query("loginctl", "show-seat", "seat0", "-p", "ActiveSession", "--value");
  const id = bound ? bound.XDG_SESSION_ID : await active();
  if (!uid || !id || !/^[a-zA-Z0-9_]+$/u.test(id)) {
    unavailable(login);
  }
  const fields = [
    "User",
    "Class",
    "Seat",
    "Active",
    "Remote",
    "Type",
    "Display",
    "Desktop",
    "LockedHint",
  ];
  const details = await query(
    "loginctl",
    "show-session",
    id,
    ...fields.flatMap((key) => ["-p", key]),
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
    session.Type !== "x11" ||
    !/^:\d+(?:\.0)?$/u.test(session.Display ?? "") ||
    (bound && session.Display?.replace(/\.0$/u, "") !== bound.DISPLAY?.replace(/\.0$/u, ""))
  ) {
    unavailable(login);
  }
  return { id, bus, session, query, active, login };
}

export async function isLocalX11Login(env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const { id, active, session } = await localLogin(env);
    return (
      typeof lockers[session.Desktop?.toLowerCase() ?? ""] === "string" && (await active()) === id
    );
  } catch {
    return false;
  }
}

async function unlockedLogin(bound?: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const { id, bus, session, query, active, login } = await localLogin(bound, signal);
  const locked = "Unlock the Gateway desktop and try again.";
  const unknown =
    "Cannot verify that the Gateway desktop is unlocked. Check the screen locker and try again.";
  if (session.LockedHint !== "no") {
    unavailable(session.LockedHint === "yes" ? locked : unknown);
  }
  const service = lockers[session.Desktop?.toLowerCase() ?? ""];
  if (typeof service !== "string") {
    unavailable(unknown);
  }
  const listing = await query("busctl", "--user", "--acquired", "--json=short", "list");
  let names: unknown;
  try {
    names = JSON.parse(listing ?? "null");
  } catch {
    unavailable(unknown);
  }
  const owner: unknown = Array.isArray(names)
    ? names.find((entry: unknown) => isRecord(entry) && entry.name === service)
    : undefined;
  if (
    !isRecord(owner) ||
    owner.session !== id ||
    typeof owner.connection !== "string" ||
    !/^:\d+\.\d+$/u.test(owner.connection)
  ) {
    unavailable(unknown);
  }
  const state = await query(
    "busctl",
    "--user",
    "--auto-start=no",
    "call",
    owner.connection,
    `/${service.replaceAll(".", "/")}`,
    service,
    "GetActive",
  );
  if (state !== "b false") {
    unavailable(state === "b true" ? locked : unknown);
  }
  if ((await active()) !== id) {
    unavailable(login);
  }
  return { id, bus, display: session.Display, query };
}

export async function linuxDesktop(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const { id, bus, display, query } = await unlockedLogin();
  const authority = await query(
    "systemd-run",
    "--user",
    "--pipe",
    "--quiet",
    "--wait",
    "--collect",
    "/usr/bin/printenv",
    "XAUTHORITY",
  );
  return {
    ...env,
    ...bus,
    DISPLAY: display,
    XDG_SESSION_ID: id,
    XDG_SESSION_TYPE: "x11",
    XAUTHORITY:
      authority?.startsWith("/") && !authority.includes("\n")
        ? authority
        : env.DISPLAY === display
          ? env.XAUTHORITY
          : undefined,
  };
}

export function linuxLoginCheck(env: NodeJS.ProcessEnv) {
  return async (signal: AbortSignal) => {
    await unlockedLogin(env, signal);
  };
}
