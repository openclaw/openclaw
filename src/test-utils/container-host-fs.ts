import type * as NodeFs from "node:fs";

const RUNTIME_DIR = `/run/user/${process.geteuid?.()}`;
const HOST_RUNTIME_DIR = `/run/host${RUNTIME_DIR}`;
const BOX_SESSION_DIR = "/run/box-session";

export const distroboxTestEnv = {
  DISTROBOX_ENTER_PATH: "/usr/bin/distrobox-enter",
  CONTAINER_ID: "dev-box",
  XDG_RUNTIME_DIR: RUNTIME_DIR,
};

type HostUserRuntime = "shared" | "private" | "absent";
let hostUserRuntime: HostUserRuntime = "absent";

export function setHostUserRuntime(next: HostUserRuntime): void {
  hostUserRuntime = next;
}

export const hostUserBusAddress = `unix:path=${HOST_RUNTIME_DIR}/bus`;
export const boxSessionBusAddress = `unix:path=${BOX_SESSION_DIR}/bus`;

export async function selectTestTransport(env: Record<string, string | undefined>) {
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim() || RUNTIME_DIR;
  const address = env.DBUS_SESSION_BUS_ADDRESS?.trim();
  return address
    ? { kind: "session-bus" as const, address, runtimeDir }
    : { kind: "runtime-bus" as const, address: `unix:path=${runtimeDir}/bus`, runtimeDir };
}

const containerMarkers = new Map<string, string>();
const isContainerMarker = (file: unknown): file is string =>
  typeof file === "string" &&
  (file.startsWith("/run/.") || file === "/etc/profile.d/distrobox_profile.sh");

export function setContainerMarker(file: string, text = ""): void {
  containerMarkers.set(file, text);
}

export function clearContainerMarkers(): void {
  containerMarkers.clear();
}

const inodes = new Map<string, number>();
const within = (file: string, dir: string) => file === dir || file.startsWith(`${dir}/`);

export function withHostUserRuntime(actual: typeof NodeFs): typeof NodeFs {
  return {
    ...actual,
    existsSync: new Proxy(actual.existsSync, {
      apply(existsSync, self, args) {
        const [file] = args;
        return isContainerMarker(file)
          ? containerMarkers.has(file)
          : Reflect.apply(existsSync, self, args);
      },
    }),
    readFileSync: new Proxy(actual.readFileSync, {
      apply(readFileSync, self, args) {
        const [file] = args;
        if (!isContainerMarker(file)) {
          return Reflect.apply(readFileSync, self, args);
        }
        const text = containerMarkers.get(file);
        if (text === undefined) {
          throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
        }
        return text;
      },
    }),
    statSync: new Proxy(actual.statSync, {
      apply(statSync, self, args) {
        const [file] = args;
        if (
          typeof file !== "string" ||
          ![RUNTIME_DIR, HOST_RUNTIME_DIR, BOX_SESSION_DIR].some((dir) => within(file, dir))
        ) {
          return Reflect.apply(statSync, self, args);
        }
        const onHost = within(file, HOST_RUNTIME_DIR);
        if (onHost && hostUserRuntime === "absent") {
          throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
        }
        const owner = onHost && hostUserRuntime === "private" ? "host" : "box";
        const key = `${owner}:${onHost ? file.slice("/run/host".length) : file}`;
        if (!inodes.has(key)) {
          inodes.set(key, inodes.size + 1);
        }
        return { dev: 50, ino: inodes.get(key) };
      },
    }),
  };
}
