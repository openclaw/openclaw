import { throwSettledAggregate } from "../infra/error-graph-internal.js";
import type { startGatewayMaintenanceTimers } from "./server-maintenance.js";

export type GatewayMaintenanceHandles = ReturnType<typeof startGatewayMaintenanceTimers>;

export async function clearGatewayMaintenanceHandles(
  maintenance: GatewayMaintenanceHandles | null,
): Promise<void> {
  if (!maintenance) {
    return;
  }
  const results = await Promise.allSettled(
    [maintenance.stopPeriodicTasks, maintenance.skillUsageCleanup].map(
      async (stop) => await stop(),
    ),
  );
  throwSettledAggregate(results, "Gateway maintenance cleanup failed");
}
