import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { normalizeWindowsPathForComparison } from "@openclaw/fs-safe/path";
import { listProcesses } from "@openclaw/proc-safe/inspect";
import { readGatewayLockProcessStartTime } from "./gateway-lock-process.js";
import {
  GatewayLockError,
  readLockPayload,
  resolveGatewayLockPaths,
  resolveGatewayOwnerStatus,
} from "./gateway-lock.js";
import { readWindowsListeningPidsOnPortSync } from "./windows-port-pids.js";

export async function hasLinuxGatewayServiceLockIdentity(
  env: NodeJS.ProcessEnv,
  pid: number,
): Promise<boolean> {
  const paths = resolveGatewayLockPaths(env);
  const uid = process.getuid?.();
  const startTime = readGatewayLockProcessStartTime(pid, "linux", 5000);
  if (startTime === null) {
    return false;
  }
  const historicalName = `gateway.${createHash("sha1").update(paths.configPath).digest("hex").slice(0, 8)}.lock`;
  for (const lockPath of [
    paths.ownerLockPath,
    paths.configLockPath,
    paths.stateLockPath,
    resolveLegacyGatewayLockPath(env),
    path.join(paths.stateDir, historicalName),
    path.join(os.tmpdir(), uid === undefined ? "clawdbot" : `clawdbot-${uid}`, historicalName),
    path.join(path.dirname(resolveLegacyGatewayLockPath(env)), historicalName),
  ]) {
    const payload = await readLockPayload(lockPath, true);
    if (!payload || (payload.role !== undefined && payload.role !== "gateway")) {
      continue;
    }
    if (
      payload.pid === pid &&
      payload.configPath === paths.configPath &&
      (payload.stateDir === undefined || payload.stateDir === paths.stateDir) &&
      payload.startTime === startTime &&
      (payload.processNamespace === undefined ||
        (await resolveGatewayOwnerStatus(pid, payload, "linux", { lockPath })) === "alive")
    ) {
      return readGatewayLockProcessStartTime(pid, "linux", 5000) === startTime;
    }
  }
  return false;
}

export function resolveLegacyGatewayLockPath(env: NodeJS.ProcessEnv): string {
  const uid = process.getuid?.();
  const lockDir = path.join(os.tmpdir(), uid === undefined ? "openclaw" : `openclaw-${uid}`);
  return resolveGatewayLockPaths(env, lockDir).configLockPath;
}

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
    } catch {}
  }
  return state === "dead" ? undefined : { pid: payload.pid, state, path: configLockPath };
}

export async function assertLegacyGatewayStoppedForMaintenance(
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const owner = await readLegacyGatewayLockIdentity(env);
  if (owner) {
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
