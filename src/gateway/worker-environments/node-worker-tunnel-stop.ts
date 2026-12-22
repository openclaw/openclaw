import type { NodeWorkerTunnelManagerOptions } from "./node-worker-tunnel.types.js";
import {
  WorkerEnvironmentInventoryClosedError,
  WorkerEnvironmentMutationPendingError,
} from "./store-errors.js";
import { joinWorkerTunnelStops } from "./tunnel-contract.js";
export async function stopStoredNodeTunnels(
  options: NodeWorkerTunnelManagerOptions,
  live: ReadonlySet<string>,
  stop: (id: string) => Promise<void>,
  retryPendingAfter?: Promise<void>,
) {
  try {
    // Return without awaiting so teardown failures stay outside this lookup catch.
    return joinWorkerTunnelStops(
      options
        .listEnvironments()
        .filter((record) => record.nodeDeviceId && !live.has(record.environmentId))
        .map((record) =>
          stop(record.environmentId).catch(async (error: unknown) => {
            if (!retryPendingAfter || !(error instanceof WorkerEnvironmentMutationPendingError)) {
              throw error;
            }
            await retryPendingAfter;
            await stop(record.environmentId);
          }),
        ),
    );
  } catch (error) {
    if (!(error instanceof WorkerEnvironmentInventoryClosedError)) {
      throw error;
    }
  }
}
