import { readFileSync, statSync } from "node:fs";
import { quoteCliArg } from "../cli/quote-cli-arg.js";

const addressKey = "DBUS_SESSION_BUS_ADDRESS";
const automaticAddress = "autolaunch:";
const desktopEnvironment = ["DISPLAY", "WAYLAND_DISPLAY"];
const socketName = "bus";
const addressFileName = "dbus-session";
const addressPrefix = `${addressKey}=`;
const runtimeDir = () => `/run/user/${process.getuid?.()}`;

function concreteAddress(address: string | undefined): address is string {
  return Boolean(address && address !== automaticAddress);
}

function discoverAddress(root: string): string | undefined {
  const socket = `${root}/${socketName}`;
  try {
    if (statSync(socket).isSocket()) {
      return `unix:path=${Buffer.from(socket).toString("hex").replace(/../g, "%$&")}`;
    }
  } catch {}
  try {
    const file = `${root}/${addressFileName}`;
    if (statSync(file).isFile()) {
      const content = readFileSync(file, "utf8");
      if (content.startsWith(addressPrefix)) {
        const address = content.slice(addressPrefix.length).replace(/[\r\n]+$/u, "");
        return concreteAddress(address) ? address : undefined;
      }
    }
  } catch {}
  return undefined;
}

export function buildGitHubHeadlessBusGuard(): string {
  if (process.platform !== "linux") {
    return "";
  }
  const roots = `${quoteCliArg(runtimeDir())} "\${XDG_RUNTIME_DIR:-${runtimeDir()}}"`;
  return [
    `if { [ -z "\${${addressKey}:-}" ] || [ "\${${addressKey}:-}" = ${quoteCliArg(automaticAddress)} ]; }`,
    `&& [ -z "${desktopEnvironment.map((name) => `\${${name}:-}`).join("")}" ]; then`,
    `${addressKey}="$(for openclaw_bus_root in ${roots}; do`,
    `if [ -S "$openclaw_bus_root/${socketName}" ]; then printf 'unix:path=';`,
    `printf '%s' "$openclaw_bus_root/${socketName}" | command -p od -An -v -tx1 | command -p tr -d '[:space:]' | command -p sed 's/../%&/g'; exit; fi;`,
    `if [ -f "$openclaw_bus_root/${addressFileName}" ]; then`,
    `openclaw_bus_address=$(command -p cat "$openclaw_bus_root/${addressFileName}" 2>/dev/null) || openclaw_bus_address=;`,
    `case "$openclaw_bus_address" in ${addressPrefix}*) openclaw_bus_address=\${openclaw_bus_address#${addressPrefix}};`,
    `while case "$openclaw_bus_address" in *${quoteCliArg("\r")}|*${quoteCliArg("\n")}) true;; *) false;; esac; do openclaw_bus_address=\${openclaw_bus_address%?}; done;`,
    `if [ -n "$openclaw_bus_address" ] && [ "$openclaw_bus_address" != ${quoteCliArg(automaticAddress)} ]; then printf '%s' "$openclaw_bus_address"; exit; fi;; esac; fi;`,
    `done; printf 'disabled:')"; export ${addressKey}; fi;`,
  ].join(" ");
}

export function resolveGitHubHeadlessBusEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (
    process.platform !== "linux" ||
    concreteAddress(env[addressKey]) ||
    desktopEnvironment.some((name) => env[name])
  ) {
    return {};
  }
  for (const root of new Set([runtimeDir(), env.XDG_RUNTIME_DIR || runtimeDir()])) {
    const address = discoverAddress(root);
    if (address) {
      return { [addressKey]: address };
    }
  }
  return { [addressKey]: "disabled:" };
}
