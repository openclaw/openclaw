import type { SystemInfoResult, SystemsHostSample } from "@openclaw/gateway-protocol";
import type { SystemsInventoryRow } from "./systems-data.ts";

const SYSTEMS_GATEWAY_STALE_MS = 30_000;
const SYSTEMS_NODE_STALE_MS = 120_000;
const SYSTEMS_HISTORY_RETENTION_MS = 6 * 60 * 60 * 1000;
// A gap longer than this between samples is drawn as a break, not a straight line.
const SYSTEMS_SAMPLE_GAP_MS = 5 * 60 * 1000;

export const SYSTEMS_RANGES = [
  { id: "15m", ms: 15 * 60 * 1000 },
  { id: "1h", ms: 60 * 60 * 1000 },
  { id: "6h", ms: SYSTEMS_HISTORY_RETENTION_MS },
] as const;
export type SystemsRangeId = (typeof SYSTEMS_RANGES)[number]["id"];

export type HostMeasurements = Pick<
  SystemInfoResult,
  | "cpuCount"
  | "loadAverage"
  | "memoryTotalBytes"
  | "memoryFreeBytes"
  | "diskTotalBytes"
  | "diskAvailableBytes"
  | "diskAvailableWithPurgeableBytes"
  | "disks"
> & { networkRxBytes?: number; networkTxBytes?: number };

export type SystemsTelemetrySample = {
  at: number;
  stats: HostMeasurements;
};

export type SeriesPoint = { at: number; value: number | null };

export function systemMeasurements(row: SystemsInventoryRow): HostMeasurements | undefined {
  return row.gatewaySystemInfo ?? row.node?.hostStats;
}

function systemObservedAt(row: SystemsInventoryRow, gatewaySampledAtMs: number | null) {
  return row.environment.id === "gateway"
    ? gatewaySampledAtMs
    : (row.node?.hostStats?.updatedAtMs ?? null);
}

export function systemIsStale(
  row: SystemsInventoryRow,
  gatewaySampledAtMs: number | null,
  now: number,
): boolean {
  const observedAt = systemObservedAt(row, gatewaySampledAtMs);
  return (
    row.environment.status !== "available" ||
    observedAt === null ||
    now - observedAt >
      (row.environment.id === "gateway" ? SYSTEMS_GATEWAY_STALE_MS : SYSTEMS_NODE_STALE_MS)
  );
}

type SystemFacts = {
  chip?: string;
  cores?: number;
  memoryTotalBytes?: number;
  diskTotalBytes?: number;
  uptimeMs?: number;
  version?: string;
};

export function systemFacts(row: SystemsInventoryRow): SystemFacts {
  const info = row.gatewaySystemInfo;
  const node = row.node;
  const stats = systemMeasurements(row);
  return {
    chip: info?.cpuModel ?? node?.hostStats?.cpuModel,
    cores: stats?.cpuCount,
    memoryTotalBytes: stats?.memoryTotalBytes,
    // Matches the machine page: one chart per volume when several are mounted, else the main disk.
    diskTotalBytes:
      info?.disks && info.disks.length > 1
        ? info.disks.reduce((total, disk) => total + disk.totalBytes, 0)
        : stats?.diskTotalBytes,
    uptimeMs: info?.hostUptimeMs ?? node?.hostStats?.uptimeMs,
    version: node?.coreVersion ?? node?.version,
  };
}

export function sampleFromHistory(
  sample: SystemsHostSample,
  cpuCount: number,
): SystemsTelemetrySample {
  const { atMs, ...stats } = sample;
  return { at: atMs, stats: { cpuCount, ...stats } };
}

/**
 * Merges samples in time order, keeping the first reading at each instant and the retention
 * window. Returns `current` itself when nothing new arrived, so unchanged history keeps identity.
 */
export function mergeTelemetry(
  current: readonly SystemsTelemetrySample[],
  incoming: readonly SystemsTelemetrySample[],
  now: number,
): readonly SystemsTelemetrySample[] {
  const known = new Set(current.map((sample) => sample.at));
  if (incoming.every((sample) => known.has(sample.at))) {
    return current;
  }
  const last = current.at(-1);
  const merged =
    last && incoming.every((sample) => sample.at > last.at)
      ? [...current, ...incoming]
      : [...current, ...incoming].toSorted((a, b) => a.at - b.at);
  const oldest = now - SYSTEMS_HISTORY_RETENTION_MS;
  return merged.filter(
    (sample, index) => sample.at >= oldest && (index === 0 || merged[index - 1]!.at !== sample.at),
  );
}

type SystemsMetric = "load" | "load5" | "memory" | "disk" | "network";

type MetricReader = {
  /** Samples that do not carry this metric are skipped, not drawn as gaps. */
  carries?: (stats: HostMeasurements) => boolean;
  read: (
    sample: SystemsTelemetrySample,
    previous: SystemsTelemetrySample | undefined,
  ) => number | undefined;
};

const hasCounters = (stats: HostMeasurements) =>
  stats.networkRxBytes !== undefined && stats.networkTxBytes !== undefined;

const METRICS: Record<SystemsMetric, MetricReader> = {
  load: { read: (sample) => sample.stats.loadAverage?.[0] },
  load5: { read: (sample) => sample.stats.loadAverage?.[1] },
  memory: { read: ({ stats }) => stats.memoryTotalBytes - stats.memoryFreeBytes },
  disk: { read: (sample) => sample.stats.diskAvailableBytes },
  // Live system.info polls carry no counters; rates span the counter-bearing samples around them.
  network: {
    carries: hasCounters,
    read: (sample, previous) => {
      const after = sample.stats;
      const before = previous?.stats;
      const elapsed = previous ? (sample.at - previous.at) / 1000 : 0;
      if (
        !before ||
        elapsed <= 0 ||
        after.networkRxBytes! < before.networkRxBytes! ||
        after.networkTxBytes! < before.networkTxBytes!
      ) {
        return undefined;
      }
      return (
        (after.networkRxBytes! -
          before.networkRxBytes! +
          after.networkTxBytes! -
          before.networkTxBytes!) /
        elapsed
      );
    },
  },
};

/** Points for one metric inside the visible range; null marks a gap in reporting. */
export function metricSeries(
  history: readonly SystemsTelemetrySample[],
  metric: SystemsMetric,
  from: number,
): SeriesPoint[] {
  return readSeries(history, METRICS[metric], from);
}

/** Free space on one mounted volume; only the Gateway's live readings list volumes. */
export function volumeSeries(
  history: readonly SystemsTelemetrySample[],
  path: string,
  from: number,
): SeriesPoint[] {
  const volume = (stats: HostMeasurements) => stats.disks?.find((disk) => disk.path === path);
  return readSeries(
    history,
    {
      carries: (stats) => stats.disks !== undefined,
      read: (sample) => volume(sample.stats)?.availableBytes,
    },
    from,
  );
}

function readSeries(
  history: readonly SystemsTelemetrySample[],
  reader: MetricReader,
  from: number,
): SeriesPoint[] {
  const points: SeriesPoint[] = [];
  let previous: SystemsTelemetrySample | undefined;
  for (const sample of history) {
    if (reader.carries && !reader.carries(sample.stats)) {
      continue;
    }
    const gap = previous !== undefined && sample.at - previous.at > SYSTEMS_SAMPLE_GAP_MS;
    const value = reader.read(sample, gap ? undefined : previous);
    previous = sample;
    if (sample.at < from) {
      continue;
    }
    if (gap && points.length > 0) {
      points.push({ at: sample.at - 1, value: null });
    }
    points.push({
      at: sample.at,
      value: value !== undefined && Number.isFinite(value) ? value : null,
    });
  }
  return points;
}

/** The newest reading; a newest sample without this metric is unknown, not the older value. */
export function latestValue(points: readonly SeriesPoint[]): number | undefined {
  return points.at(-1)?.value ?? undefined;
}

/** Sums one metric across machines at each sample time, carrying each machine's last value. */
export function fleetSeries(
  histories: readonly (readonly SystemsTelemetrySample[])[],
  metric: Exclude<SystemsMetric, "network">,
  from: number,
): SeriesPoint[] {
  const series = histories.map((history) => metricSeries(history, metric, from));
  const times = [...new Set(series.flatMap((points) => points.map((point) => point.at)))].toSorted(
    (a, b) => a - b,
  );
  const cursors = series.map(() => 0);
  const last = series.map((): SeriesPoint | undefined => undefined);
  // A machine's last value carries only until its reporting gap would break its own line;
  // an instant with no fresh contribution is a gap, not zero.
  return times.map((at) => {
    let total: number | null = null;
    series.forEach((points, index) => {
      while (cursors[index]! < points.length && points[cursors[index]!]!.at <= at) {
        last[index] = points[cursors[index]!];
        cursors[index]! += 1;
      }
      const point = last[index];
      if (point && point.value !== null && at - point.at <= SYSTEMS_SAMPLE_GAP_MS) {
        total = (total ?? 0) + point.value;
      }
    });
    return { at, value: total };
  });
}
