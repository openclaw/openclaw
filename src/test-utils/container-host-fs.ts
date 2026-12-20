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

export function withHostUserRuntime(actual: typeof NodeFs): typeof NodeFs {
  return {
    ...actual,
    statSync: new Proxy(actual.statSync, {
      apply(statSync, self, args) {
        const [file] = args;
        if (file !== RUNTIME_DIR && file !== HOST_RUNTIME_DIR) {
          return Reflect.apply(statSync, self, args);
        }
        if (file === HOST_RUNTIME_DIR && hostUserRuntime === "absent") {
          throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
        }
        const ino = file === HOST_RUNTIME_DIR && hostUserRuntime === "private" ? 2 : 1;
        return { dev: 50, ino };
      },
    }),
  };
}
