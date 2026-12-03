import os from "node:os";
import path from "node:path";
import { normalizeWindowsPathForComparison } from "@openclaw/fs-safe/path";
import { listProcesses } from "@openclaw/proc-safe/inspect";
import {
  GatewayLockError,
  readLockPayload,
  resolveGatewayLockPaths,
  resolveGatewayOwnerStatus,
} from "./gateway-lock.js";
import { readWindowsListeningPidsOnPortSync } from "./windows-port-pids.js";

/** Historical per-config lock that older Gateways wrote under the system temporary directory. */
export function resolveLegacyGatewayLockPath(env: NodeJS.ProcessEnv): string {
  const uid = process.getuid?.();
  const lockDir = path.join(os.tmpdir(), uid === undefined ? "openclaw" : `openclaw-${uid}`);
  return resolveGatewayLockPaths(env, lockDir).configLockPath;
}

/** Published 2026.6.33 Gateways predate state-local locks and SQLite coordinators. */
export async function readLegacyGatewayLockIdentity(
  env: NodeJS.ProcessEnv,
  ownedService?: { pid: number; port: number; executable: string },
) {
  const configLockPath = resolveLegacyGatewayLockPath(env);
  const { configPath } = resolveGatewayLockPaths(env);
  const payload = await readLockPayload(configLockPath, true).catch((cause: unknown) => {
    throw new GatewayLockError(
      `Legacy Gateway lock could not be read at ${configLockPath}; inspect that file as the Gateway service account before retrying maintenance.`,
      cause,
    );
  });
  if (!payload) {
    return undefined;
  }
  let state = await resolveGatewayOwnerStatus(payload.pid, payload, process.platform, {
    lockPath: configLockPath,
  });
  // April wrote only PID, config path and creation time. The service inspector
  // already matched the registered argv; bind its PID to the actual listener.
  if (
    state === "unknown" &&
    process.platform === "win32" &&
    ownedService?.pid === payload.pid &&
    payload.configPath === configPath &&
    payload.processNamespace === undefined &&
    payload.startTime === undefined &&
    payload.role === undefined &&
    payload.ownerId === undefined &&
    payload.machineIdentity === undefined
  ) {
    try {
      const listeners = readWindowsListeningPidsOnPortSync(ownedService.port);
      const [resident] = listProcesses({
        pids: [payload.pid],
        includeCommand: true,
        timeoutMs: 5000,
      });
      if (
        listeners.length &&
        listeners.every((pid) => pid === payload.pid) &&
        resident?.owner === "same" &&
        resident.identity &&
        !resident.identity.exited &&
        Math.floor(resident.identity.startTimeMicros / 1000) <= Date.parse(payload.createdAt) &&
        resident.command?.executable &&
        normalizeWindowsPathForComparison(resident.command.executable) ===
          normalizeWindowsPathForComparison(ownedService.executable)
      ) {
        state = "alive";
      }
    } catch {
      // Unavailable native evidence leaves the lock unverified.
    }
  }
  return state === "dead" ? undefined : { pid: payload.pid, state, path: configLockPath };
}

export async function assertLegacyGatewayStoppedForMaintenance(
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const owner = await readLegacyGatewayLockIdentity(env);
  if (owner) {
    // `gateway recover-lock` inspects the state-local lock directory, and on Linux this file too.
    // macOS and Windows keep their own rule: a namespace-less owner counts as stopped once its
    // heartbeat is old and its PID is gone, so their refusal still asks to stop the process.
    const next =
      owner.path === resolveGatewayLockPaths(env).configLockPath
        ? owner.state === "alive" || process.platform !== "linux"
          ? "Stop that process before retrying."
          : "If that process has stopped on this host and in every container sharing this state, run `openclaw gateway recover-lock` to inspect and explicitly recover it."
        : process.platform === "linux"
          ? "If that process has stopped on this host and in every container sharing this directory, run `openclaw gateway recover-lock` as the Gateway service account with the same TMPDIR to inspect and explicitly recover it, or remove that file as the Gateway service account."
          : "If that process has stopped on this host and in every container sharing this directory, remove that file as the Gateway service account.";
    throw new GatewayLockError(
      `Legacy Gateway lock ${owner.path} still has a live or unverified owner (PID ${owner.pid}). ${next}`,
    );
  }
}
