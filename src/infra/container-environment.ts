import fs from "node:fs";
import { endianness } from "node:os";
import { parseTcpPort } from "./tcp-port.js";

let containerEnvironmentCache: boolean | undefined;

export function isContainerEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    Boolean(env.FLY_MACHINE_ID?.trim() && env.FLY_APP_NAME?.trim()) ||
    (containerEnvironmentCache ??= detectContainerEnvironment())
  );
}

function detectContainerEnvironment(): boolean {
  for (const sentinelPath of ["/.dockerenv", "/run/.containerenv", "/var/run/.containerenv"]) {
    try {
      fs.accessSync(sentinelPath, fs.constants.F_OK);
      return true;
    } catch {}
  }

  try {
    const cgroup = fs.readFileSync("/proc/1/cgroup", "utf8");
    if (
      /\/docker\/|cri-containerd-[0-9a-f]|containerd\/[0-9a-f]{64}|\/kubepods[/.]|\blxc\b/.test(
        cgroup,
      )
    ) {
      return true;
    }
  } catch {}

  return false;
}

export function resolveContainerPublishedGatewayPort(): number | undefined {
  const raw = process.env.OPENCLAW_CONTAINER_PUBLISHED_GATEWAY_PORT?.trim();
  if (!raw || !isContainerEnvironment()) {
    return undefined;
  }
  const port = /^(?:(?:127\.0\.0\.1|0\.0\.0\.0):)?(\d+)$/.exec(raw)?.[1];
  return parseTcpPort(port) ?? undefined;
}

export function isContainerLoopbackPeer(host: string, peer: string): boolean {
  const port = resolveContainerPublishedGatewayPort();
  if (
    !port ||
    process.env.OPENCLAW_CONTAINER_PUBLISHED_GATEWAY_PORT?.trim() !== `127.0.0.1:${port}` ||
    host !== (port === 80 ? "127.0.0.1" : `127.0.0.1:${port}`)
  ) {
    return false;
  }

  try {
    for (const line of fs.readFileSync("/proc/net/route", "utf8").split("\n")) {
      const fields = line.split(/\s+/);
      const [, destination, gateway, flags] = fields;
      const mask = fields[7];
      if (destination === "00000000" && mask === "00000000" && flags === "0003" && gateway) {
        const bytes = Buffer.from(gateway, "hex");
        return (endianness() === "LE" ? bytes.toReversed() : bytes).join(".") === peer;
      }
    }
  } catch {}
  return false;
}
