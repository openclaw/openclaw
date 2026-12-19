import { existsSync } from "node:fs";
import { quoteCliArg } from "../cli/quote-cli-arg.js";

const sessionEnvironment = ["DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "WAYLAND_DISPLAY"];
const sessionBusNames = ["bus", "dbus-session"];
const runtimeDir = () => `/run/user/${process.getuid?.()}`;

export function buildGitHubHeadlessBusGuard(): string {
  if (process.platform !== "linux") {
    return "";
  }
  const roots = [quoteCliArg(runtimeDir()), `"\${XDG_RUNTIME_DIR:-${runtimeDir()}}"`];
  const conditions = [
    `[ -z "${sessionEnvironment.map((name) => `\${${name}:-}`).join("")}" ]`,
    ...roots.flatMap((root) => sessionBusNames.map((name) => `[ ! -e ${root}/${name} ]`)),
  ];
  return `if ${conditions.join(" && ")}; then export DBUS_SESSION_BUS_ADDRESS=disabled:; fi;`;
}

export function resolveGitHubHeadlessBusEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.platform !== "linux" || sessionEnvironment.some((name) => env[name])) {
    return {};
  }
  const roots = new Set([runtimeDir(), env.XDG_RUNTIME_DIR || runtimeDir()]);
  const existing = [...roots].some((root) =>
    sessionBusNames.some((name) => existsSync(`${root}/${name}`)),
  );
  return existing ? {} : { DBUS_SESSION_BUS_ADDRESS: "disabled:" };
}
