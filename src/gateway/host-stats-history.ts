import type { NodeHostStatsPayload } from "../../packages/gateway-protocol/src/schema/nodes.js";
import {
  SYSTEMS_HISTORY_MAX_WINDOW_MS,
  type SystemsHistoryResult,
  type SystemsHostSample,
} from "../../packages/gateway-protocol/src/schema/system-info.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { NODE_HOST_STATS_INTERVAL_MS } from "../shared/node-host-stats.js";

const SYSTEMS_HISTORY_DEFAULT_WINDOW_MS = 60 * 60 * 1000;
// Nodes publish once a minute; the cap bounds memory if a client publishes faster.
const MAX_SAMPLES_PER_SERIES = (2 * SYSTEMS_HISTORY_MAX_WINDOW_MS) / NODE_HOST_STATS_INTERVAL_MS;
const log = createSubsystemLogger("gateway/systems");

function toSample(stats: NodeHostStatsPayload, atMs: number): SystemsHostSample {
  return {
    atMs,
    ...(stats.loadAverage ? { loadAverage: stats.loadAverage } : {}),
    memoryTotalBytes: stats.memoryTotalBytes,
    memoryFreeBytes: stats.memoryFreeBytes,
    ...(stats.diskTotalBytes !== undefined
      ? { diskTotalBytes: stats.diskTotalBytes, diskAvailableBytes: stats.diskAvailableBytes }
      : {}),
    ...(stats.networkRxBytes !== undefined && stats.networkTxBytes !== undefined
      ? { networkRxBytes: stats.networkRxBytes, networkTxBytes: stats.networkTxBytes }
      : {}),
  };
}

function append(series: SystemsHostSample[], sample: SystemsHostSample): void {
  const last = series.at(-1);
  if (last && sample.atMs <= last.atMs) {
    return;
  }
  series.push(sample);
  const oldest = sample.atMs - SYSTEMS_HISTORY_MAX_WINDOW_MS;
  let expired = 0;
  while (expired < series.length && series[expired]!.atMs < oldest) {
    expired += 1;
  }
  series.splice(0, Math.max(expired, series.length - MAX_SAMPLES_PER_SERIES));
}

/** Recent host statistics for the Gateway machine and each node, kept in memory only. */
export class HostStatsHistory {
  private readonly gateway: SystemsHostSample[] = [];
  private readonly nodes = new Map<string, SystemsHostSample[]>();

  recordNode(nodeId: string, stats: NodeHostStatsPayload, atMs: number): void {
    let series = this.nodes.get(nodeId);
    if (!series) {
      series = [];
      this.nodes.set(nodeId, series);
    }
    append(series, toSample(stats, atMs));
  }

  recordGateway(stats: NodeHostStatsPayload, atMs: number): void {
    append(this.gateway, toSample(stats, atMs));
  }

  read(params: { windowMs?: number; sinceMs?: number }, nowMs: number): SystemsHistoryResult {
    const after = Math.max(
      nowMs - (params.windowMs ?? SYSTEMS_HISTORY_DEFAULT_WINDOW_MS),
      (params.sinceMs ?? -1) + 1,
    );
    const pick = (series: readonly SystemsHostSample[]) =>
      series.filter((sample) => sample.atMs >= after);
    this.prune(nowMs);
    const nodes: SystemsHistoryResult["nodes"] = [];
    for (const [nodeId, series] of this.nodes) {
      const samples = pick(series);
      if (samples.length > 0) {
        nodes.push({ nodeId, samples });
      }
    }
    return {
      sampledAtMs: nowMs,
      intervalMs: NODE_HOST_STATS_INTERVAL_MS,
      gateway: pick(this.gateway),
      nodes,
    };
  }

  /** Drops nodes silent for the whole retention window, so departed machines do not accumulate. */
  prune(nowMs: number): void {
    for (const [nodeId, series] of this.nodes) {
      if ((series.at(-1)?.atMs ?? 0) < nowMs - SYSTEMS_HISTORY_MAX_WINDOW_MS) {
        this.nodes.delete(nodeId);
      }
    }
  }

  /** Samples the Gateway machine on the node publishing cadence until the returned stop runs. */
  startGatewaySampling(sample: () => Promise<NodeHostStatsPayload>): () => void {
    let stopped = false;
    let failureLogged = false;
    const tick = async () => {
      try {
        const stats = await sample();
        if (!stopped) {
          const nowMs = Date.now();
          this.recordGateway(stats, nowMs);
          this.prune(nowMs);
        }
      } catch (error) {
        if (!failureLogged) {
          failureLogged = true;
          log.warn(`failed to sample Gateway host statistics: ${formatErrorMessage(error)}`);
        }
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), NODE_HOST_STATS_INTERVAL_MS);
    timer.unref();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }
}
