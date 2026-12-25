import fs from "node:fs";
import { getProcessStartTime } from "../shared/pid-alive.js";
import { readProcessMachineIdentity } from "./current-machine-identity.js";
import { readProcessInstance } from "./current-process-instance.js";
import {
  classifyGatewayOwnerProcessNamespace,
  GATEWAY_OWNER_HEARTBEAT_STALE_MS,
  readGatewayLockProcessNamespace,
  readLockHeartbeat,
} from "./gateway-lock-payload.js";
import { isLockOwnerDefinitelyStale } from "./stale-lock-file.js";

export function readGatewayLockProcessEvidence() {
  const processNamespace = readGatewayLockProcessNamespace();
  return {
    processNamespace,
    pidNsInitStartTicks: getProcessStartTime(1) ?? undefined,
    machineIdentity: process.platform === "darwin" ? readProcessMachineIdentity() : undefined,
    processInstance: processNamespace === null ? readProcessInstance() : undefined,
  };
}

export function classifyGatewayLockProcessNamespace(
  holder:
    | {
        processNamespace?: unknown;
        machineIdentity?: unknown;
        processInstance?: unknown;
        pid?: unknown;
        startTime?: unknown;
      }
    | null
    | undefined,
  lockPath?: string,
): "same" | "dead" | "unknown" {
  if (
    (process.platform === "win32" || process.platform === "darwin") &&
    holder &&
    holder.processNamespace === undefined &&
    lockPath
  ) {
    try {
      if (
        Date.now() - fs.statSync(lockPath).mtimeMs > GATEWAY_OWNER_HEARTBEAT_STALE_MS &&
        isLockOwnerDefinitelyStale({ payload: { pid: holder.pid, starttime: holder.startTime } })
      ) {
        return "dead";
      }
    } catch {}
    return "unknown";
  }
  // Only an explicit null records a failed probe. Keep legacy locks and
  // usable OS evidence on their own paths, even when the PID matches.
  if (
    holder?.processNamespace === null &&
    holder.pid === process.pid &&
    holder.processInstance === readProcessInstance()
  ) {
    return "same";
  }
  return classifyGatewayOwnerProcessNamespace(holder?.processNamespace, {
    machineIdentity: holder?.machineIdentity,
    readGatewayHeartbeat: lockPath ? () => readLockHeartbeat(lockPath) : undefined,
  });
}
