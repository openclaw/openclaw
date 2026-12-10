import {
  pruneSupersededSilentPairedDevices,
  type PrunedSupersededPairedDevice,
} from "../infra/device-pairing.js";
import { reconcileRevokedDeviceWorker } from "./device-worker-revocation.js";
import { clearRemovedNodeRuntimeState } from "./node-runtime-state.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

type PruneContext = Pick<
  GatewayRequestContext,
  | "broadcast"
  | "hasConnectedClientsForDevice"
  | "invalidateClientsForDevice"
  | "disconnectClientsForDevice"
  | "workerEnvironmentService"
  | "workerPlacementDispatchService"
> & {
  cron?: Pick<GatewayRequestContext["cron"], "list" | "getJob">;
  logGateway: Pick<GatewayRequestContext["logGateway"], "info" | "warn">;
  nodeRegistry: Pick<GatewayRequestContext["nodeRegistry"], "updateSurface">;
};

/**
 * After a silent auto-approval, retire older silent pairings of the same client
 * cluster. Ephemeral state dirs mint a fresh deviceId per run and every run
 * re-pairs silently, so without this the paired-device list grows without bound
 * (dozens of stale operator/node records per host).
 */
export async function pruneSupersededSilentPairingsAfterApproval(params: {
  deviceId: string;
  connectedDeviceIds: readonly string[];
  context: PruneContext;
}): Promise<PrunedSupersededPairedDevice[]> {
  const { context } = params;
  const pruned = await pruneSupersededSilentPairedDevices({
    deviceId: params.deviceId,
    protectedDeviceIds: [
      ...params.connectedDeviceIds,
      ...(await listAutomationDeviceIds(context.cron)),
    ],
    isDeviceConnected: (deviceId) => context.hasConnectedClientsForDevice?.(deviceId) ?? false,
  });
  // The whole batch is already deleted. Retire every retained authority before
  // worker cleanup can yield or fail on an earlier device.
  for (const entry of pruned) {
    context.invalidateClientsForDevice?.(entry.deviceId, { reason: "device-pair-removed" });
  }
  for (const entry of pruned) {
    context.logGateway.info(
      `device pairing pruned superseded silent pairing device=${entry.deviceId} roles=${entry.roles.join(",") || "none"}`,
    );
    if (entry.roles.includes("node")) {
      // Persistent pruning is a node removal owner too. Clear disconnected
      // queues, wake lifecycles, and runtime metadata before session teardown.
      clearRemovedNodeRuntimeState({ nodeId: entry.deviceId, context });
    }
    await reconcileRevokedDeviceWorker(context, entry.deviceId);
    if (entry.roles.includes("node")) {
      context.broadcast(
        "node.pair.resolved",
        { requestId: "", nodeId: entry.deviceId, decision: "removed", ts: Date.now() },
        { dropIfSlow: true },
      );
    }
    context.disconnectClientsForDevice?.(entry.deviceId);
  }
  return pruned;
}

/**
 * A saved automation re-admits the device it was created through on every run, so
 * housekeeping must not delete that pairing: only an explicit removal revokes it.
 */
async function listAutomationDeviceIds(cron: PruneContext["cron"]): Promise<string[]> {
  if (!cron) {
    return [];
  }
  const jobs = await cron.list({ includeDisabled: true });
  return jobs.flatMap((job) => {
    const stored = cron.getJob(job.id);
    const stream = stored?.streamOperatorSource;
    return [
      stored?.operatorSource?.source.snapshot.device?.deviceId,
      stream && "device" in stream ? stream.device?.deviceId : undefined,
    ].filter((id): id is string => typeof id === "string");
  });
}
