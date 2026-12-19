import fs from "node:fs";
import { parseTcpPort } from "./tcp-port.js";

let containerEnvironmentCache: boolean | undefined;

export function isContainerEnvironment(): boolean {
  return (containerEnvironmentCache ??= detectContainerEnvironment());
}

function detectContainerEnvironment(): boolean {
  if (process.env.FLY_MACHINE_ID?.trim() && process.env.FLY_APP_NAME?.trim()) {
    return true;
  }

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

export function resolveContainerPublishedGatewayPort({
  requireLoopback = false,
}: { requireLoopback?: boolean } = {}): number | undefined {
  const raw = process.env.OPENCLAW_CONTAINER_PUBLISHED_GATEWAY_PORT?.trim();
  if (!raw || !isContainerEnvironment()) {
    return undefined;
  }
  const pattern = requireLoopback
    ? /^127\.0\.0\.1:(\d+)$/
    : /^(?:(?:127\.0\.0\.1|0\.0\.0\.0):)?(\d+)$/;
  const port = pattern.exec(raw)?.[1];
  return parseTcpPort(port) ?? undefined;
}
