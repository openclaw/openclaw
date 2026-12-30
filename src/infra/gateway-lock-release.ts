import type { OpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import {
  joinOpenClawStateDatabaseBorrowers,
  releaseOpenClawStateDatabaseCustody,
} from "../state/openclaw-state-db-cache.js";
import type { GatewayLockRole } from "./gateway-lock-payload.js";
import type { GatewayOwnerLease } from "./gateway-owner-lease.js";

export async function drainGatewayLockResources(
  lease: GatewayOwnerLease | undefined,
  maintenance: Pick<OpenClawDatabaseMaintenanceScope, "close"> | undefined,
  role: GatewayLockRole,
): Promise<void> {
  if (role !== "gateway") {
    await lease?.release();
    await maintenance?.close();
    return;
  }
  await joinOpenClawStateDatabaseBorrowers();
  await maintenance?.close();
  await releaseOpenClawStateDatabaseCustody(lease?.release);
}
