import os from "node:os";
import type { NodeHostStatsPayload } from "../../packages/gateway-protocol/src/schema/nodes.js";
import { tryReadDiskSpace } from "../infra/disk-space.js";
import { readHostFreeMemoryBytes } from "../infra/host-memory.js";
import { tryReadDiskAvailableWithPurgeable } from "../infra/macos-purgeable-disk.js";
import { readNetworkCounters } from "../infra/network-counters.js";

function clampFinite(value: number, maximum = Number.MAX_SAFE_INTEGER): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(maximum, value)) : 0;
}

/** `diskPath` picks the volume to report; the Gateway reports its state directory's volume. */
export function sampleNodeHostStats(diskPath = os.homedir()): NodeHostStatsPayload {
  const memoryTotalBytes = Math.round(clampFinite(os.totalmem()));
  const memoryFreeBytes = Math.round(clampFinite(readHostFreeMemoryBytes(), memoryTotalBytes));
  const loads = os.loadavg();
  const loadAverage: [number, number, number] = [
    clampFinite(loads[0]!, 100_000),
    clampFinite(loads[1]!, 100_000),
    clampFinite(loads[2]!, 100_000),
  ];
  const disk = tryReadDiskSpace(diskPath);
  const diskTotalBytes =
    disk?.totalBytes == null ? undefined : Math.round(clampFinite(disk.totalBytes));
  return {
    cpuCount: Math.max(1, Math.min(4096, os.cpus().length)),
    ...(loadAverage.some((load) => load !== 0) ? { loadAverage } : {}),
    memoryTotalBytes,
    memoryFreeBytes,
    ...(disk && diskTotalBytes !== undefined
      ? {
          diskTotalBytes,
          diskAvailableBytes: Math.round(clampFinite(disk.availableBytes, diskTotalBytes)),
        }
      : {}),
  };
}

/** Adds the machine facts and network counters that Gateways advertising host-stats details accept. */
export async function sampleNodeHostStatsDetails(
  diskPath = os.homedir(),
  options: { purgeableDisk?: boolean } = {},
): Promise<NodeHostStatsPayload> {
  const stats = sampleNodeHostStats(diskPath);
  const { diskTotalBytes: totalBytes, diskAvailableBytes: availableBytes } = stats;
  const [network, diskAvailableWithPurgeableBytes] = await Promise.all([
    readNetworkCounters(),
    options.purgeableDisk && totalBytes !== undefined && availableBytes !== undefined
      ? tryReadDiskAvailableWithPurgeable(diskPath, { availableBytes, totalBytes })
      : undefined,
  ]);
  const cpuModel = os.cpus()[0]?.model.trim().slice(0, 256);
  return {
    ...stats,
    ...(diskAvailableWithPurgeableBytes !== undefined ? { diskAvailableWithPurgeableBytes } : {}),
    ...(cpuModel ? { cpuModel } : {}),
    uptimeMs: Math.round(clampFinite(os.uptime() * 1000)),
    ...(network ? { networkRxBytes: network.rxBytes, networkTxBytes: network.txBytes } : {}),
  };
}
