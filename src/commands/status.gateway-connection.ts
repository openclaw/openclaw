// Keeps verbose human text and status-all connection sections consistent.

import { stat } from "node:fs/promises";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { resolveStateDir } from "../config/state-dir.js";
import { projectGatewayUrlForDiagnostics } from "../gateway/connection-details.js";
import type { RuntimeEnv } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import {
  resolveStatusGatewayProbeTimeoutMs,
  type StatusGatewayProbeBudget,
} from "./status.gateway-probe-budget.js";
import type { NodeOnlyGatewayInfo } from "./status.node-mode.js";
import type { StatusScanOverviewResult } from "./status.scan-overview.ts";

/** An override selects CLI files, not a different listener. Only report a live listener tied to a different folder. */
export async function resolveDifferentGatewayFolders(
  scan: Pick<
    StatusScanOverviewResult["gatewaySnapshot"],
    "gatewayConnection" | "gatewayReachable"
  > & { env?: NodeJS.ProcessEnv },
  budget: StatusGatewayProbeBudget,
) {
  const env = scan.env;
  if (
    !env?.OPENCLAW_STATE_DIR?.trim() ||
    !scan.gatewayReachable ||
    scan.gatewayConnection.urlSource !== "local loopback"
  ) {
    return undefined;
  }
  const cli = resolveStateDir(env);
  const profileEnv = { ...env, OPENCLAW_STATE_DIR: undefined, OPENCLAW_CONFIG_PATH: undefined };
  const gateway = resolveStateDir(profileEnv);
  const remaining = resolveStatusGatewayProbeTimeoutMs(budget);
  if (cli === gateway || remaining === 0) {
    return undefined;
  }
  const caller = getAsyncWorkSignal();
  const timeout = AbortSignal.timeout(Math.min(remaining, 1_000));
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  try {
    const [left, right] = await Promise.all([
      stat(cli, { bigint: true }),
      stat(gateway, { bigint: true }),
    ]);
    if (
      !left.isDirectory() ||
      !right.isDirectory() ||
      !left.ino ||
      !right.ino ||
      sameFileIdentity(left, right)
    ) {
      return undefined;
    }
    const { readLockPayload, resolveGatewayLockPaths, resolveGatewayOwnerStatus } =
      await import("../infra/gateway-lock.js");
    const { ownerLockPath } = resolveGatewayLockPaths(profileEnv);
    const owner = await readLockPayload(ownerLockPath, false, signal);
    const endpoint = new URL(scan.gatewayConnection.url);
    if (
      !owner?.stateDir ||
      owner.role !== "gateway" ||
      owner.port !== Number(endpoint.port) ||
      !owner.port
    ) {
      return undefined;
    }
    if (
      !sameFileIdentity(right, await stat(owner.stateDir, { bigint: true })) ||
      (await resolveGatewayOwnerStatus(owner.pid, owner, process.platform, {
        lockPath: ownerLockPath,
        deadlineMs: budget.gatewayProbeDeadlineMs,
        signal,
      })) !== "alive"
    ) {
      return undefined;
    }
    const { inspectPortUsage } = await import("../infra/ports-inspect.js");
    const { listeners } = await inspectPortUsage(owner.port, {
      probeHosts: [endpoint.hostname],
      knownRuntimePid: owner.pid,
      deadlineMs: budget.gatewayProbeDeadlineMs,
      signal,
    });
    if (listeners.length && listeners.every(({ pid }) => pid === owner.pid)) {
      return { cli, gateway };
    }
  } catch {
    // Unavailable process or filesystem evidence is not a mismatch.
    caller?.throwIfAborted();
  }
  return undefined;
}

export function logGatewayConnectionDetails(params: {
  runtime: Pick<RuntimeEnv, "log">;
  info: (value: string) => string;
  message: string;
  trailingBlankLine?: boolean;
}) {
  params.runtime.log(params.info("Gateway connection:"));
  for (const line of params.message.split("\n")) {
    params.runtime.log(`  ${line}`);
  }
  if (params.trailingBlankLine) {
    params.runtime.log("");
  }
}

/** Builds status-all gateway connection details, including remote-url fallback diagnostics. */
export function resolveStatusAllConnectionDetails(params: {
  nodeOnlyGateway: NodeOnlyGatewayInfo | null;
  remoteUrlMissing: boolean;
  gatewayConnection: StatusScanOverviewResult["gatewaySnapshot"]["gatewayConnection"];
  bindMode?: string | null;
  configPath: string;
}): string {
  if (params.nodeOnlyGateway) {
    return params.nodeOnlyGateway.connectionDetails;
  }
  if (!params.remoteUrlMissing) {
    return params.gatewayConnection.message;
  }
  // Remote mode without a URL probes local fallback only so the report can still diagnose config.
  return [
    "Gateway mode: remote",
    "Gateway target: (missing gateway.remote.url)",
    `Config: ${params.configPath}`,
    `Bind: ${params.bindMode ?? "loopback"}`,
    `Local fallback (used for checks): ${projectGatewayUrlForDiagnostics(params.gatewayConnection.url)}`,
    "Fix: set gateway.remote.url, or set gateway.mode=local.",
  ].join("\n");
}
