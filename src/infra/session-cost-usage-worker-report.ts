import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { createUsageCalendar } from "../shared/usage-calendar.js";
import {
  countCreatorModelTokens,
  type UsageCreatorModelVerification,
} from "../shared/usage-creator-model.js";
import { hasSessionUsageTables } from "../state/openclaw-agent-session-usage-schema.js";
import { sha256Hex } from "./crypto-digest.js";
import {
  readSessionCostUsageRollupRowsInDatabase,
  type SessionCostUsageDeferredMetadata,
  type SessionCostUsageRollupRow,
} from "./session-cost-usage-cache.kernel.js";
import {
  resolveUsageCostTranscriptFiles,
  type UsageCostCollectionAccess,
} from "./session-cost-usage-collection.js";
import {
  decodeUsageCostPartition,
  USAGE_COST_QUARTER_MS,
  type UsageCostPartition,
} from "./session-cost-usage-partitions.js";
import {
  readSessionCostUsagePartitionsInDatabase,
  readSessionUsageSourceRowsInDatabase,
} from "./session-cost-usage-partitions.worker.js";
import { projectSessionCostSummaries } from "./session-cost-usage-projection.js";
import {
  matchesUsageCostSqliteGeneration,
  type createUsageCostCollectionAccess,
} from "./session-cost-usage-refresh-inputs.worker.js";
import {
  decodeUsageCostRollup,
  decodeUsageCostRollupEnvelope,
  USAGE_COST_ROLLUP_VERSION,
  type UsageCostRollupEntry,
} from "./session-cost-usage-rollup-codec.js";
import {
  createSessionUsageRollupData,
  type SessionUsageRollupData,
} from "./session-cost-usage-rollup.js";
import { sessionUsageRollupFromRows } from "./session-cost-usage-rows.js";
import {
  scanUsageCostRollupInWorker,
  USAGE_REPLAY_BYTES,
  UsageReplayBudgetDeferredError,
} from "./session-cost-usage-worker-refresh.js";
import type {
  UsageCostWorkerOperation,
  UsageCostWorkerResult,
} from "./session-cost-usage-worker.types.js";
import type { UsageCostTranscriptFile, UsageDailyBucket } from "./session-cost-usage.types.js";
import type { EngineConnection } from "./sql-connection.js";
import { runSqliteReadSnapshotSync } from "./sqlite-transaction.js";
import { isTransientSqliteError } from "./unhandled-rejections.js";
import { WorkerTaskError } from "./worker-task-pool.js";

type RollupScan = Omit<
  Parameters<typeof scanUsageCostRollupInWorker>[0],
  "file" | "previous" | "sqliteRollup" | "verifyPrefix"
>;

type TableEntry = UsageCostRollupEntry & { appliedSeq?: number };

export function prepareUsageCostReportEntry(params: {
  row: SessionCostUsageRollupRow;
  body: (row: SessionCostUsageRollupRow) => Uint8Array | null;
  partitions: (filePath: string) => UsageCostPartition[];
  includeUntimestamped?: boolean;
  startMs?: number;
  endMs?: number;
  pricingFingerprint: string;
  throwIfCancelled: () => void;
}) {
  params.throwIfCancelled();
  const blob = params.body(params.row);
  const envelope = decodeUsageCostRollupEnvelope(params.row.valueJson, params.pricingFingerprint);
  params.throwIfCancelled();
  const startMs = params.startMs ?? Number.NEGATIVE_INFINITY;
  const endMs = params.endMs ?? Number.POSITIVE_INFINITY;
  const aligned =
    (!Number.isFinite(startMs) || startMs % USAGE_COST_QUARTER_MS === 0) &&
    (!Number.isFinite(endMs) || (endMs + 1) % USAGE_COST_QUARTER_MS === 0);
  const lifetimeThroughCutoff =
    params.startMs === undefined && params.includeUntimestamped === true;
  const selected =
    blob && envelope?.projection && (aligned || lifetimeThroughCutoff)
      ? params.partitions(params.row.key)
      : undefined;
  return { valueJson: params.row.valueJson, blob, envelope, selected };
}

function areRollupBucketsAlignedToRange(params: {
  buckets: Record<string, SessionUsageRollupData["buckets"][string]>;
  startMs?: number;
  endMs?: number;
  includeUntimestamped?: boolean;
  dayBucket: UsageDailyBucket;
}): boolean {
  const startMs = params.startMs ?? Number.NEGATIVE_INFINITY;
  const endMs = params.endMs ?? Number.POSITIVE_INFINITY;
  const aligned =
    (!Number.isFinite(startMs) || startMs % USAGE_COST_QUARTER_MS === 0) &&
    (!Number.isFinite(endMs) || (endMs + 1) % USAGE_COST_QUARTER_MS === 0);
  const lifetimeThroughCutoff =
    params.startMs === undefined && params.includeUntimestamped === true;
  if (!aligned && !lifetimeThroughCutoff) {
    return false;
  }
  const calendar = createUsageCalendar(params.dayBucket);
  return Object.values(params.buckets).every((bucket) => {
    const first = bucket.firstTimestampMs ?? bucket.timestampMs;
    const last = bucket.lastTimestampMs ?? bucket.timestampMs;
    if ((bucket.lastTimestampMs ?? bucket.timestampMs + USAGE_COST_QUARTER_MS - 1) > endMs) {
      return false;
    }
    if (first === last) {
      return true;
    }
    const from = calendar.at(first);
    const to = calendar.at(last);
    return from.date === to.date && from.offset === to.offset;
  });
}

export async function replayUsageCostReportEntry(params: {
  cached: TableEntry;
  file: UsageCostTranscriptFile | undefined;
  startMs?: number;
  endMs?: number;
  scan: RollupScan;
  throwIfCancelled: () => void;
  replayBudget: { remainingBytes: number; deadline: number };
}): Promise<UsageCostRollupEntry | null | undefined> {
  const { cached, file, scan } = params;
  if (!file) {
    return undefined;
  }
  const startMs = params.startMs ?? Number.NEGATIVE_INFINITY;
  const endMs = params.endMs ?? Number.POSITIVE_INFINITY;
  const checkpoint = cached.checkpoint;
  const prefix =
    checkpoint.kind === "sqlite" &&
    cached.appliedSeq !== undefined &&
    cached.appliedSeq > checkpoint.maxSeq
      ? checkpoint
      : undefined;
  const snapshotFile = prefix
    ? { ...file, maxSeq: cached.appliedSeq, size: prefix.size }
    : checkpoint.kind === "sqlite"
      ? {
          ...file,
          maxSeq: checkpoint.maxSeq,
          eventCount: checkpoint.eventCount,
          size: checkpoint.size,
          mtimeMs: checkpoint.mtimeMs,
        }
      : { ...file, size: checkpoint.observedSize, mtimeMs: checkpoint.observedMtimeMs };
  const budget = params.replayBudget;
  if (snapshotFile.size > budget.remainingBytes || performance.now() >= budget.deadline) {
    return null;
  }
  budget.remainingBytes -= snapshotFile.size;
  const exhausted = new Error("Usage report replay budget exhausted");
  const checkProgress = () => {
    params.throwIfCancelled();
    if (performance.now() >= budget.deadline) {
      throw exhausted;
    }
  };
  const canonical = await scanUsageCostRollupInWorker({
    ...scan,
    ...(prefix
      ? {
          verifyPrefix: prefix,
          replayBudget: {
            remainingBytes: budget.remainingBytes + snapshotFile.size,
            allowOversize: false,
          },
        }
      : {}),
    file: snapshotFile,
    sqliteRollup: { kind: "exact", startMs, endMs },
    checkProgress,
    resolveCosts: async (pairs) => {
      checkProgress();
      const costs = await scan.resolveCosts(pairs);
      checkProgress();
      return costs;
    },
  }).catch((error: unknown) => {
    params.throwIfCancelled();
    if (error === exhausted || error instanceof UsageReplayBudgetDeferredError) {
      if (prefix) {
        budget.remainingBytes = 0;
      }
      return null;
    }
    if (error instanceof WorkerTaskError) {
      throw error;
    }
    return undefined;
  });
  params.throwIfCancelled();
  if (canonical === null) {
    return null;
  }
  if (!canonical) {
    return undefined;
  }
  if (prefix) {
    const verified = canonical.checkpoint;
    if (verified.kind !== "sqlite" || verified.maxSeq !== cached.appliedSeq) {
      return undefined;
    }
    budget.remainingBytes -= Math.max(0, verified.size - snapshotFile.size);
    if (budget.remainingBytes < 0) {
      return null;
    }
    file.maxSeq = verified.maxSeq;
    file.eventCount = verified.eventCount;
    file.size = verified.size;
  } else if (canonical.checkpoint.anchorHash !== checkpoint.anchorHash) {
    return undefined;
  }
  return { ...canonical, scannedAt: cached.scannedAt };
}

function needsModelReplay(
  rollup: SessionUsageRollupData,
  params: {
    verifyCreatorModel?: UsageCreatorModelVerification;
    includeUntimestamped?: boolean;
    dayBucket: UsageDailyBucket;
  },
) {
  const pair = params.verifyCreatorModel;
  if (!pair) {
    return false;
  }
  const days = pair.selectedDays?.length ? new Set(pair.selectedDays) : undefined;
  const calendar = days && createUsageCalendar(params.dayBucket);
  return (
    (!days &&
      params.includeUntimestamped &&
      countCreatorModelTokens(rollup.untimestamped.models, pair).needsCheck) ||
    Object.values(rollup.buckets).some(
      (bucket) =>
        (!days || days.has(calendar!.at(bucket.firstTimestampMs ?? bucket.timestampMs).date)) &&
        countCreatorModelTokens(bucket.models, pair).needsCheck,
    )
  );
}

export async function readUsageCostReportEntry(params: {
  prepared: ReturnType<typeof prepareUsageCostReportEntry>;
  file: UsageCostTranscriptFile | undefined;
  startMs?: number;
  endMs?: number;
  dayBucket: UsageDailyBucket;
  scan: RollupScan;
  throwIfCancelled: () => void;
  replayBudget: { remainingBytes: number; deadline: number };
  cacheBudget: { remainingBytes: number };
  includeUntimestamped?: boolean;
  verifyCreatorModel?: UsageCreatorModelVerification;
}): Promise<UsageCostRollupEntry | null | undefined> {
  const { file, scan } = params;
  params.throwIfCancelled();
  const { valueJson, blob, envelope, selected } = params.prepared;
  const cached = decodeUsageCostRollup(
    valueJson,
    scan.pricingFingerprint,
    blob,
    params.cacheBudget,
  );
  params.throwIfCancelled();
  if (!cached || (!envelope?.projection && !needsModelReplay(cached.rollup, params))) {
    return cached;
  }
  if (!file) {
    return undefined;
  }
  const startMs = params.startMs ?? Number.NEGATIVE_INFINITY;
  const endMs = params.endMs ?? Number.POSITIVE_INFINITY;
  if (selected && envelope?.projection) {
    const startMonth = Number.isFinite(startMs)
      ? `${new Date(startMs).toISOString().slice(0, 7)}-01`
      : "";
    const endMonth = Number.isFinite(endMs)
      ? `${new Date(endMs).toISOString().slice(0, 7)}-01`
      : "\uffff";
    const expected = envelope.projection.dates.filter((date) => {
      return date >= startMonth && date <= endMonth;
    });
    if (selected.length !== expected.length) {
      return undefined;
    }
    const rollup = createSessionUsageRollupData();
    rollup.untimestamped = cached.rollup.untimestamped;
    for (const partition of selected) {
      params.throwIfCancelled();
      const day = decodeUsageCostPartition(partition.valueJson, partition.blob, params.cacheBudget);
      if (day === null) {
        return null;
      }
      if (!day) {
        return undefined;
      }
      for (const [key, bucket] of Object.entries(day.buckets)) {
        if (bucket.timestampMs >= startMs && bucket.timestampMs <= endMs) {
          rollup.buckets[key] = bucket;
        }
      }
    }
    if (
      areRollupBucketsAlignedToRange({
        buckets: rollup.buckets,
        startMs: params.startMs,
        endMs: params.endMs,
        includeUntimestamped: true,
        dayBucket: params.dayBucket,
      })
    ) {
      if (!needsModelReplay(rollup, params)) {
        return { ...cached, rollup };
      }
    }
  }
  return replayUsageCostReportEntry({
    cached,
    file,
    startMs: params.startMs,
    endMs: params.endMs,
    scan,
    throwIfCancelled: params.throwIfCancelled,
    replayBudget: params.replayBudget,
  });
}

export async function projectUsageCostSessionsInWorker(params: {
  operation: Extract<UsageCostWorkerOperation, { kind: "sessions" }>;
  sessionPaths: ReadonlyArray<string | undefined>;
  access: UsageCostCollectionAccess;
  readFreshness: ReturnType<typeof createUsageCostCollectionAccess>["readFreshness"];
  readCache: <T>(read: (db: EngineConnection) => T, empty: () => T) => Promise<T>;
  scan: RollupScan;
  throwIfCancelled: () => void;
}): Promise<UsageCostWorkerResult> {
  const { operation, sessionPaths, throwIfCancelled } = params;
  const selectedPaths = sessionPaths.filter((path) => path !== undefined);
  const replayBudget = { remainingBytes: USAGE_REPLAY_BYTES, deadline: performance.now() + 5_000 };
  const metadataLimit = Math.min(new Set(selectedPaths).size, 20_000);
  const cacheBudget = {
    remainingBytes: (operation.reportBudgetBytes ?? 32 * 1024 * 1024) - metadataLimit * 256,
    deferredPaths: new Set<string>(),
    deferredMetadata: new Map<string, SessionCostUsageDeferredMetadata>(),
    metadataLimit,
    pricingFingerprint: operation.pricingFingerprint,
  };
  const project = async (
    rows: SessionCostUsageRollupRow[],
    entries: Map<string, ReturnType<typeof prepareUsageCostReportEntry>>,
    tableEntries: Map<string, TableEntry> = new Map(),
  ): Promise<UsageCostWorkerResult> => {
    const byPath = new Map(rows.map((row) => [row.key, row]));
    const selected = operation.sessions.flatMap((session, index) =>
      byPath.has(sessionPaths[index] ?? "") ||
      cacheBudget.deferredPaths.has(sessionPaths[index] ?? "")
        ? [{ session, filePath: sessionPaths[index] }]
        : [],
    );
    const sqliteSnapshots = [];
    const unresolved = [];
    for (const { session, filePath } of selected) {
      const marker = parseSqliteSessionFileMarker(session.sessionFile);
      const tableEntry = filePath ? tableEntries.get(filePath) : undefined;
      const envelope = filePath ? entries.get(filePath)?.envelope : undefined;
      const deferred = filePath ? cacheBudget.deferredMetadata.get(filePath) : undefined;
      const checkpoint = tableEntry?.checkpoint ?? envelope?.checkpoint ?? deferred?.checkpoint;
      if (marker && filePath && checkpoint?.kind === "sqlite") {
        sqliteSnapshots.push({
          session,
          marker,
          filePath,
          appliedSeq: tableEntry?.appliedSeq,
          checkpoint,
          generation:
            tableEntry?.checkpoint.kind === "sqlite"
              ? tableEntry.checkpoint.generation
              : envelope?.checkpoint.kind === "sqlite"
                ? envelope.checkpoint.generation
                : undefined,
          generationHash: deferred?.sqliteGenerationHash,
        });
      } else if (!marker) {
        unresolved.push(session.sessionFile);
      }
    }
    const mutations = sqliteSnapshots.length
      ? await params.readFreshness(
          sqliteSnapshots.map(({ marker }) => marker),
          sqliteSnapshots.some(({ appliedSeq }) => appliedSeq !== undefined),
        )
      : [];
    const appendFreshness = new Map<string, boolean>();
    const sqliteMutationTimes = new Map<string, number>();
    const snapshots: UsageCostTranscriptFile[] = [];
    for (const [index, snapshot] of sqliteSnapshots.entries()) {
      const { session, filePath, checkpoint, generation, generationHash } = snapshot;
      const mutation = mutations[index];
      if (
        !mutation ||
        (generationHash
          ? generationHash !== sha256Hex(JSON.stringify(mutation.generation))
          : (generation ?? null) !== mutation.generation)
      ) {
        continue;
      }
      if (snapshot.appliedSeq !== undefined) {
        appendFreshness.set(filePath, snapshot.appliedSeq === mutation.lastSeq);
      }
      sqliteMutationTimes.set(filePath, mutation.mtimeMs);
      snapshots.push({
        kind: "sqlite",
        filePath,
        sourcePath: session.sessionFile,
        sessionId: session.sessionId,
        mtimeMs: snapshot.appliedSeq !== undefined ? mutation.mtimeMs : checkpoint.mtimeMs,
        size: checkpoint.size,
        maxSeq: checkpoint.maxSeq,
        eventCount: checkpoint.eventCount,
        generation: mutation.generation,
        cold: mutation.cold,
      });
    }
    const reportFiles = [
      ...snapshots,
      ...(await resolveUsageCostTranscriptFiles(unresolved, params.access)),
    ];
    const filesByPath = new Map(
      reportFiles.flatMap((file) => (file ? [[file.filePath, file] as const] : [])),
    );
    const { startMs, endMs, dayBucket } = operation;
    const scan = params.scan;
    const consumed = new Set<string>();
    const invalidRows = new Map<string, SessionCostUsageRollupRow>();
    const source = {
      deferredPaths: cacheBudget.deferredPaths,
      deferredMetadata: cacheBudget.deferredMetadata,
      readRow(filePath: string) {
        consumed.add(filePath);
        return byPath.get(filePath);
      },
      readBody: (row: SessionCostUsageRollupRow) => entries.get(row.key)?.blob ?? null,
      readDirectEntry: (filePath: string) => tableEntries.get(filePath),
      async readEntry(row: SessionCostUsageRollupRow) {
        const fromTables = tableEntries.get(row.key);
        if (fromTables) {
          if (
            !needsModelReplay(fromTables.rollup, operation) &&
            areRollupBucketsAlignedToRange({
              buckets: fromTables.rollup.buckets,
              startMs,
              endMs,
              includeUntimestamped: operation.includeUntimestamped,
              dayBucket,
            })
          ) {
            return fromTables;
          }
          return replayUsageCostReportEntry({
            cached: fromTables,
            file: filesByPath.get(row.key),
            startMs,
            endMs,
            scan,
            throwIfCancelled,
            replayBudget,
          });
        }
        return readUsageCostReportEntry({
          startMs,
          endMs,
          dayBucket,
          throwIfCancelled,
          replayBudget,
          cacheBudget,
          scan,
          verifyCreatorModel: operation.verifyCreatorModel,
          includeUntimestamped: operation.includeUntimestamped,
          prepared: entries.get(row.key)!,
          file: filesByPath.get(row.key),
        });
      },
      onInvalidBody(key: string) {
        const row = byPath.get(key);
        if (row) {
          invalidRows.set(key, row);
        }
      },
      remainingRows: (function* () {
        for (const row of byPath.values()) {
          if (!consumed.has(row.key)) {
            yield row;
          }
        }
      })(),
    };
    const result = {
      kind: "sessions" as const,
      ...(await projectSessionCostSummaries({
        ...source,
        ...operation,
        modelMode:
          entries.size > 0 && operation.modelMode === "search" ? "monthly" : operation.modelMode,
        files: sessionPaths.map((filePath) => filesByPath.get(filePath ?? "")),
        sqliteMutationTimes,
        appendFreshness,
      })),
      remainingReportBytes: Math.max(0, cacheBudget.remainingBytes),
    };
    throwIfCancelled();
    return { ...result, invalidRows: [...invalidRows.values()] };
  };
  const empty = (): {
    rows: SessionCostUsageRollupRow[];
    entries: Map<string, ReturnType<typeof prepareUsageCostReportEntry>>;
    tableEntries: Map<string, TableEntry>;
  } => ({ rows: [], entries: new Map(), tableEntries: new Map() });
  try {
    const snapshot = await params.readCache(
      (db) =>
        runSqliteReadSnapshotSync(db, () => {
          if (hasSessionUsageTables(db)) {
            const loaded = readSessionUsageSourceRowsInDatabase(db, {
              rollupKeys: selectedPaths,
              includeAppliedSequence: Boolean(operation.verifyCreatorModel),
              pricingFingerprint: operation.pricingFingerprint,
              startMs: operation.startMs,
              endMs: operation.endMs,
              includeUntimestamped: operation.includeUntimestamped,
              budget: cacheBudget,
              throwIfCancelled,
            });
            const rows: SessionCostUsageRollupRow[] = [];
            const tableEntries = new Map<string, TableEntry>();
            for (const [key, sourceEntry] of loaded) {
              const { checkpoint } = sourceEntry.facts;
              const appliedSeq =
                operation.verifyCreatorModel &&
                checkpoint.kind === "sqlite" &&
                sourceEntry.appliedSeq !== null &&
                sourceEntry.appliedSeq > checkpoint.maxSeq
                  ? sourceEntry.appliedSeq
                  : undefined;
              if (
                appliedSeq !== undefined &&
                checkpoint.kind === "sqlite" &&
                !matchesUsageCostSqliteGeneration(checkpoint, sourceEntry.checkpointGeneration)
              ) {
                continue;
              }
              rows.push({ key, updatedAt: sourceEntry.updatedAt, valueJson: "" });
              tableEntries.set(key, {
                appliedSeq,
                version: USAGE_COST_ROLLUP_VERSION,
                pricingFingerprint: sourceEntry.facts.pricingFingerprint,
                scannedAt: sourceEntry.facts.scannedAt,
                includesTimedUsage: sourceEntry.facts.includesTimedUsage,
                parsedRecords: 0,
                countedRecords: 0,
                checkpoint: sourceEntry.facts.checkpoint,
                rollup: sessionUsageRollupFromRows(sourceEntry.rows),
              });
            }
            return { rows, entries: new Map(), tableEntries };
          }
          const bodies = new Map<string, Uint8Array | null>();
          const rows = readSessionCostUsageRollupRowsInDatabase(db, selectedPaths, {
            includeBody: true,
            throwIfCancelled,
            budget: cacheBudget,
          }).map(({ blob, ...row }) => {
            bodies.set(row.key, blob);
            return row;
          });
          let partitions: Map<string, UsageCostPartition[]> | undefined;
          const entries = new Map(
            rows.map((row) => [
              row.key,
              prepareUsageCostReportEntry({
                row,
                ...operation,
                throwIfCancelled,
                body: (cachedRow) => bodies.get(cachedRow.key) ?? null,
                partitions: (filePath) => {
                  partitions ??= readSessionCostUsagePartitionsInDatabase(
                    db,
                    rows
                      .filter((cachedRow) => !cacheBudget.deferredPaths.has(cachedRow.key))
                      .map((cachedRow) => cachedRow.key),
                    operation.startMs,
                    operation.endMs,
                    throwIfCancelled,
                    cacheBudget,
                  );
                  return partitions.get(filePath) ?? [];
                },
              }),
            ]),
          );
          return { rows, entries, tableEntries: new Map<string, UsageCostRollupEntry>() };
        }),
      empty,
    );
    return await project(snapshot.rows, snapshot.entries, snapshot.tableEntries);
  } catch (error) {
    if (!isTransientSqliteError(error)) {
      throw error;
    }
    const fallback = empty();
    return project(fallback.rows, fallback.entries);
  }
}
