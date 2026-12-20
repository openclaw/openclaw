import type * as NodeFs from "node:fs";

const RUNTIME_DIR = `/run/user/${process.geteuid?.()}`;
const HOST_RUNTIME_DIR = `/run/host${RUNTIME_DIR}`;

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

const inodes = new Map<string, number>();
const within = (file: string, dir: string) => file === dir || file.startsWith(`${dir}/`);

export function withHostUserRuntime(actual: typeof NodeFs): typeof NodeFs {
  return {
    ...actual,
    statSync: new Proxy(actual.statSync, {
      apply(statSync, self, args) {
        const [file] = args;
        if (
          typeof file !== "string" ||
          !(within(file, RUNTIME_DIR) || within(file, HOST_RUNTIME_DIR))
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
