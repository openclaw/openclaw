import {
  resolveSessionArchiveReadPathPrefix,
  sessionArchiveCachePrefix,
  SESSION_ARCHIVE_ZSTD_SUFFIX,
} from "../config/sessions/archive-compression.js";
import type { SessionCostUsageRollupRow } from "./session-cost-usage-cache.kernel.js";
import { USAGE_CACHE_READ_BYTES } from "./session-cost-usage-expressions.js";
import {
  decodeUsageCostPartition,
  type UsageCostPartition,
} from "./session-cost-usage-partitions.js";
import {
  decodeUsageCostRollup,
  matchesUsageJsonlCheckpoint,
  USAGE_COST_ROLLUP_VERSION,
  type UsageCostRollupEntry,
  type UsageCostRollupEnvelope,
} from "./session-cost-usage-rollup-codec.js";
import type { UsageCostWorkerHostEffects } from "./session-cost-usage-worker.types.js";
import type { UsageCostTranscriptFile } from "./session-cost-usage.types.js";

type PruneRows = UsageCostWorkerHostEffects["prune-rows"]["input"];

export function createUsageCostRollupPruner(send: (rows: PruneRows) => Promise<void>) {
  let batch: PruneRows = [];
  let batchBytes = 0;
  const flush = async () => {
    if (batch.length === 0) {
      return;
    }
    await send(batch);
    batch = [];
    batchBytes = 0;
  };
  return {
    flush,
    async prune(row: SessionCostUsageRollupRow) {
      const value = new TextEncoder().encode(row.valueJson);
      const rowBytes = value.byteLength + 2 * row.key.length;
      if (batch.length > 0 && (batch.length >= 1024 || batchBytes + rowBytes > 1024 * 1024)) {
        await flush();
      }
      batch.push({ key: row.key, value, updatedAt: row.updatedAt });
      batchBytes += rowBytes;
    },
  };
}

export function createUsageArchiveIndex(
  sources: Iterable<
    readonly [string, Pick<UsageCostTranscriptFile, "kind" | "sourcePath"> & { aliases?: string[] }]
  >,
) {
  const currentKeys = new Map<string, { primary: string; preferred: boolean }>();
  for (const [primary, file] of sources) {
    if (file.kind !== "jsonl") {
      continue;
    }
    for (const sourcePath of [file.sourcePath, ...(file.aliases ?? [])]) {
      if (sourcePath === primary && !sourcePath.endsWith(SESSION_ARCHIVE_ZSTD_SUFFIX)) {
        continue;
      }
      const id = sourcePath.endsWith(SESSION_ARCHIVE_ZSTD_SUFFIX)
        ? resolveSessionArchiveReadPathPrefix(sourcePath, ".")
        : sourcePath;
      currentKeys.set(id, { primary, preferred: sourcePath === file.sourcePath });
    }
  }
  if (!currentKeys.size) {
    return undefined;
  }
  const resolve = (key: string) => currentKeys.get(sessionArchiveCachePrefix(key) ?? key);
  const previous = new Map<string, { key: string; updatedAt: number; preferred: boolean }[]>();
  return {
    currentKey: (key: string) => resolve(key)?.primary,
    hasPrior: (primary: string) => previous.has(primary),
    remember(key: string, updatedAt: number) {
      const owner = resolve(key);
      if (!owner || owner.primary === key) {
        return;
      }
      const entries = previous.get(owner.primary) ?? [];
      entries.push({ key, updatedAt, preferred: owner.preferred });
      previous.set(owner.primary, entries);
    },
    priorKeys(primary: string) {
      // A sibling may have refreshed later than the selected physical archive.
      return (previous.get(primary) ?? [])
        .toSorted((a, b) => Number(b.preferred) - Number(a.preferred) || b.updatedAt - a.updatedAt)
        .map((entry) => entry.key);
    },
    get size() {
      return previous.size;
    },
  };
}

type RollupBody = { blob: Uint8Array | null };

export async function loadUsageCostRollupEntry(
  row: SessionCostUsageRollupRow,
  envelope: UsageCostRollupEnvelope,
  read: {
    pricingFingerprint: string;
    readPartitionedBody: (
      row: SessionCostUsageRollupRow,
    ) => Promise<
      | (RollupBody & { partitions: UsageCostPartition[]; quarterDates: ReadonlySet<string> })
      | undefined
    >;
    readBody: (key: string) => Promise<RollupBody | undefined>;
  },
) {
  let priorPartitions: UsageCostPartition[] = [];
  let priorQuarterDates: ReadonlySet<string> = new Set();
  if (envelope.body.bytes > USAGE_CACHE_READ_BYTES) {
    return { entry: undefined, priorPartitions, priorQuarterDates };
  }
  let body: RollupBody | undefined;
  if (envelope.projection) {
    const snapshot = await read.readPartitionedBody(row);
    body = snapshot;
    priorPartitions = snapshot?.partitions ?? [];
    priorQuarterDates = snapshot?.quarterDates ?? priorQuarterDates;
  } else {
    body = await read.readBody(row.key);
  }
  const budget = { remainingBytes: USAGE_CACHE_READ_BYTES };
  let entry =
    (body && decodeUsageCostRollup(row.valueJson, read.pricingFingerprint, body.blob, budget)) ??
    undefined;
  if (entry && envelope.projection) {
    if (priorPartitions.length !== envelope.projection.dates.length) {
      entry = undefined;
    } else {
      for (const partition of priorPartitions) {
        const day = decodeUsageCostPartition(partition.valueJson, partition.blob, budget);
        if (!day) {
          entry = undefined;
          break;
        }
        Object.assign(entry.rollup.buckets, day.buckets);
      }
    }
  }
  return { entry, priorPartitions, priorQuarterDates };
}

export function carryUsageCostRollupToFile(
  carried: UsageCostRollupEntry,
  file: UsageCostTranscriptFile,
): UsageCostRollupEntry | undefined {
  if (carried.checkpoint.kind !== "jsonl") {
    return undefined;
  }
  return {
    ...carried,
    version: USAGE_COST_ROLLUP_VERSION,
    checkpoint: {
      ...carried.checkpoint,
      parsedOffset: file.size,
      observedSize: file.size,
      observedMtimeMs: file.mtimeMs,
      device: file.device ?? 0,
      inode: file.inode ?? 0,
      undecodable: 1,
    },
  };
}

export function isCarriedArchiveCurrent(
  checkpoint: UsageCostRollupEntry["checkpoint"] | undefined,
  file: UsageCostTranscriptFile,
): boolean {
  return (
    checkpoint?.kind === "jsonl" &&
    checkpoint.undecodable !== undefined &&
    matchesUsageJsonlCheckpoint(checkpoint, file)
  );
}
