import { withStateMaintenanceWait } from "../infra/gateway-state-owner-cold-admission.js";
import { routeLogsToStderr } from "../logging/console.js";
import type { OpenClawStateOwnershipWorkerReply } from "./openclaw-state-ownership-worker.js";
import {
  inspectOpenClawStateOwnershipInProcess,
  type OpenClawExternalStateOwnership,
} from "./openclaw-state-ownership.js";
import { encodeOpenClawStateWorkerError } from "./openclaw-state-worker-error.js";

function inspect(databasePath: string | undefined): OpenClawStateOwnershipWorkerReply {
  try {
    if (!databasePath) {
      throw new Error("Shared-state ownership worker requires a database path");
    }
    const ownership: OpenClawExternalStateOwnership | null =
      inspectOpenClawStateOwnershipInProcess(databasePath);
    return { ok: true, ownershipJson: JSON.stringify(ownership) };
  } catch (error) {
    const workerError = encodeOpenClawStateWorkerError(error, { includeOrdinary: true });
    if (!workerError) {
      throw error;
    }
    return { ok: false, workerError };
  }
}

routeLogsToStderr();
const reply = withStateMaintenanceWait(
  () => inspect(process.argv[2]),
  Number(process.argv[3] ?? 0),
);
process.stdout.write(JSON.stringify(reply));
