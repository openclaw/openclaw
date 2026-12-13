import { getHeapStatistics } from "node:v8";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import type { WorkerTaskControl } from "@openclaw/worker-runtime/worker";
import {
  isSessionArchiveDecodeError,
  resolveSessionArchiveReadPathPrefix,
} from "../config/sessions/archive-compression.js";
import {
  formatSqliteSessionFileMarker,
  type SqliteSessionFileMarker,
} from "../config/sessions/legacy-sqlite-marker.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import { encodeOpenClawStateWorkerError } from "../state/openclaw-state-worker-error.js";
import { hasErrnoCode } from "./errno.js";
import { formatErrorMessage } from "./errors.js";
import {
  readSessionCostUsageRollupPageInDatabase,
  readSessionCostUsageRollupBodyInDatabase,
  type SessionCostUsageRollupRow,
  type UsageCostRollupPageScope,
} from "./session-cost-usage-cache.kernel.js";
import {
  listUsageCountedTranscriptFiles,
  listUsageCountedTranscriptSources,
  readUsageCostTranscriptSourceStats,
  resolveUsageCostTranscriptFiles,
  resolveUsageCostTranscriptPaths,
  resolveUsageCostTranscriptSourcePath,
} from "./session-cost-usage-collection.js";
import { UsageMemoryLimitError } from "./session-cost-usage-expressions.js";
import {
  readUsageLatencyInDatabase,
  type UsageLatencyResult,
} from "./session-cost-usage-latency.worker.js";
import { readUsageOverviewSqlInWorker } from "./session-cost-usage-overview-sql.worker.js";
import {
  partitionUsageCostRollup,
  type UsageCostPartition,
} from "./session-cost-usage-partitions.js";
import {
  listBehindSessionUsageSourcesInDatabase,
  readSessionCostUsageRollupWithPartitionsInDatabase,
  readSessionUsageSourceUpdatesInDatabase,
  type SessionUsageRowsWrite,
} from "./session-cost-usage-partitions.worker.js";
import {
  deriveUsageCostQuarterBackfill,
  listUsageCostQuarterGapsInDatabase,
  readUsageCostQuarterDatesInDatabase,
  type UsageCostQuarterBackfillRow,
} from "./session-cost-usage-quarters.worker.js";
import {
  createUsageCostCollectionAccess,
  matchesUsageCostSqliteMutation,
  usageRefreshInputs,
} from "./session-cost-usage-refresh-inputs.worker.js";
import {
  canUseUsageCostRollupForPartial,
  decodeUsageCostRollupEnvelope,
  encodeUsageCostRollupFacts,
  type UsageCostRollupEnvelope,
  isUsageCostRollupFresh,
  USAGE_COST_ROLLUP_VERSION,
  type UsageCostRollupEntry,
} from "./session-cost-usage-rollup-codec.js";
import { projectUsageCostQuartersInWorker } from "./session-cost-usage-worker-overview.js";
import {
  carryUsageCostRollupToFile,
  isCarriedArchiveCurrent,
  createSupersededArchiveKeyResolver,
  loadUsageCostRollupEntry,
  createUsageCostRollupPruner,
} from "./session-cost-usage-worker-prune.js";
import {
  createUsageCostWorkerPriceResolver,
  createUsageCostTranscriptReader,
  scanUsageCostRollupInWorker,
} from "./session-cost-usage-worker-refresh.js";
import { projectUsageCostSessionsInWorker } from "./session-cost-usage-worker-report.js";
import type {
  UsageCostWorkerDatabase,
  UsageCostWorkerHostEffects,
  UsageCostWorkerInput,
  UsageCostWorkerReply,
  UsageCostWorkerResult,
} from "./session-cost-usage-worker.types.js";
import type { EngineConnection } from "./sql-connection.js";
import { runSqliteReadSnapshotSync } from "./sqlite-transaction.js";
import { isTransientSqliteError } from "./unhandled-rejections.js";
import type { WorkerTaskChannel } from "./worker-task-server.js";

type ReadDatabase = <T>(
  database: UsageCostWorkerDatabase,
  read: () => T | Promise<T>,
) => Promise<T>;

export async function executeUsageCostWorker(
  input: UsageCostWorkerInput,
  channel: WorkerTaskChannel,
  control: WorkerTaskControl,
  readDatabase: ReadDatabase,
): Promise<UsageCostWorkerResult> {
  const checkProgress = () => {
    control.throwIfCancelled();
    const { used_heap_size, heap_size_limit } = getHeapStatistics();
    if (used_heap_size > Math.min(256 * 1024 * 1024, heap_size_limit / 2)) {
      throw new UsageMemoryLimitError();
    }
  };
  const { location, operation } = input;
  const { env } = location;
  channel.consumeInput();
  const host = async <Kind extends keyof UsageCostWorkerHostEffects>(
    kind: Kind,
    value: UsageCostWorkerHostEffects[Kind]["input"],
    transfer: ArrayBuffer[] = [],
  ): Promise<UsageCostWorkerHostEffects[Kind]["output"]> => {
    control.throwIfCancelled();
    const response = await channel.request({ kind, input: value }, transfer);
    response.consumed();
    control.throwIfCancelled();
    // SAFETY: Channel request IDs pair this value with the host dispatch for the requested kind.
    return response.input as UsageCostWorkerHostEffects[Kind]["output"];
  };
  const target = (agentId: string, storePath: string) => {
    const binding = input.stores.find(
      (entry) => entry.agentId === agentId && entry.storePath === storePath,
    )?.database;
    const owned = input.databases.find(
      (entry) => entry.agentId === binding?.agentId && entry.path === binding.path,
    );
    if (!owned) {
      throw new Error("Usage worker requested an unowned database");
    }
    return owned;
  };
  const readStore = <T>(agentId: string, storePath: string, read: () => T) => {
    const database = target(agentId, storePath);
    return control.runNativeSection(() => readDatabase(database, read));
  };
  if (operation.kind === "logs" || operation.kind === "timeseries") {
    const { readUsageDetailInWorker } = await import("./session-cost-usage-details.worker.js");
    return readUsageDetailInWorker({
      operation,
      target,
      readDatabase,
      env,
      control,
      resolveCosts: createUsageCostWorkerPriceResolver((pairs) => host("pricing", pairs), 4096),
    });
  }
  const { yieldRead, readRows, settleReadPacing } = createUsageCostTranscriptReader({
    target,
    readStore,
    readFacts: (marker) => readFacts(marker),
    control,
    env,
    cooperativePacing: operation.kind === "refresh" && operation.background === true,
  });
  const refreshInputs =
    operation.kind === "refresh" ? usageRefreshInputs(location.databasePath) : undefined;
  const { access, readFacts, readFreshness } = createUsageCostCollectionAccess({
    input,
    target,
    readStore,
    yieldRead,
    readCheckpoint: async (marker) => {
      if (operation.kind !== "refresh") {
        return undefined;
      }
      const database = target(marker.agentId, marker.storePath);
      const row = await readMetadata(
        formatSqliteSessionFileMarker({ ...marker, storePath: database.path }),
      );
      const checkpoint = row && decodeEnvelope(row)?.checkpoint;
      if (checkpoint?.kind === "sqlite") {
        const { eventCount, maxSeq, size, mtimeMs, generation } = checkpoint;
        return { eventCount, maxSeq, size, mtimeMs, generation };
      }
      return undefined;
    },
  });
  if (operation.kind === "inventory") {
    const files = await listUsageCountedTranscriptSources(location.agentId, {
      ...access,
      storePath: location.storePath,
      minMtimeMs: operation.minMtimeMs,
    });
    return {
      kind: "inventory",
      files: files.map((file) => ({
        kind: file.kind,
        sourcePath: file.sourcePath,
        sessionId: file.sessionId,
        mtimeMs: file.mtimeMs,
      })),
    };
  }

  // Resolve keys before synchronously capturing the report's bounded cache inputs.
  const sessionPaths =
    operation.kind === "sessions"
      ? await resolveUsageCostTranscriptPaths(
          operation.sessions.map((session) => session.sessionFile),
          access,
        )
      : undefined;
  const cacheDatabase = input.databases.find(
    (entry) => entry.path === location.databasePath && entry.agentId === location.agentId,
  );
  if (!cacheDatabase) {
    throw new Error("Usage cache database is not owned by this worker operation");
  }
  const readCache = <T>(
    read: (db: EngineConnection) => T,
    missing: T,
    database = cacheDatabase,
  ): T => {
    const result = withOpenClawAgentDatabaseReadOnly(({ db }) => read(db), {
      ...database,
      env,
    });
    return result.found ? result.value : missing;
  };
  const readPartitionedBody = async (row: SessionCostUsageRollupRow) => {
    const receipt = refreshInputs?.rollupReceipt();
    const cached = refreshInputs?.readRollup(row.key, receipt);
    if (cached?.body) {
      return cached.body;
    }
    const body = await control.runNativeSection(() =>
      readDatabase(cacheDatabase, () =>
        readCache(
          (db) =>
            runSqliteReadSnapshotSync(db, () => {
              const stored = readSessionCostUsageRollupWithPartitionsInDatabase(db, row.key);
              return (
                stored && {
                  ...stored,
                  quarterDates: readUsageCostQuarterDatesInDatabase(db, row.key),
                }
              );
            }),
          undefined,
        ),
      ),
    );
    if (body) {
      refreshInputs?.retainRollup(receipt, { row, body });
    }
    return body;
  };
  const resolveCosts = createUsageCostWorkerPriceResolver((pairs) => host("pricing", pairs));
  const readGeneration = async (marker: SqliteSessionFileMarker) => readFacts(marker)?.generation;
  // A busy cache reads as not yet summarized; reports stay partial and refreshes retry.
  const readCacheOrEmpty = <T>(
    read: (db: EngineConnection) => T,
    empty: () => T,
    database = cacheDatabase,
  ): Promise<T> =>
    control.runNativeSection(() =>
      readDatabase(database, () => {
        try {
          return readCache(read, empty(), database);
        } catch (error) {
          if (!isTransientSqliteError(error)) {
            throw error;
          }
          return empty();
        }
      }),
    );
  const isCacheStore = (marker: SqliteSessionFileMarker) => {
    const database = target(marker.agentId, marker.storePath);
    return database.path === cacheDatabase.path && database.agentId === cacheDatabase.agentId;
  };
  if (operation.kind === "latency") {
    // Turns live in the agent's session store, which a custom store path keeps apart from the cache.
    return readCacheOrEmpty(
      (db) => readUsageLatencyInDatabase(db, operation),
      (): UsageLatencyResult => ({ kind: "latency", rows: [] }),
      target(location.agentId, location.storePath),
    );
  }
  if (operation.kind === "overview-sql") {
    const storePath = access.resolveSqliteStorePath(location.agentId, location.storePath);
    return readUsageOverviewSqlInWorker({
      operation,
      agentId: location.agentId,
      listFiles: () =>
        listUsageCountedTranscriptFiles(location.agentId, {
          ...access,
          storePath: location.storePath,
          minMtimeMs: operation.startMs,
        }),
      sessionFileOf: (sessionId) =>
        formatSqliteSessionFileMarker({ agentId: location.agentId, sessionId, storePath }),
      readCache: readCacheOrEmpty,
      isCacheStore,
    });
  }
  const loadRollupEntry = (row: SessionCostUsageRollupRow, envelope: UsageCostRollupEnvelope) =>
    loadUsageCostRollupEntry(row, envelope, {
      pricingFingerprint: operation.pricingFingerprint,
      readPartitionedBody,
      readBody: (key) =>
        control.runNativeSection(() =>
          readDatabase(cacheDatabase, () =>
            readCache((db) => readSessionCostUsageRollupBodyInDatabase(db, key), undefined),
          ),
        ),
    });

  if (operation.kind === "summary" || operation.kind === "overview") {
    return projectUsageCostQuartersInWorker({
      operation,
      access,
      inventory: async () =>
        (
          await listUsageCountedTranscriptSources(location.agentId, {
            ...access,
            storePath: location.storePath,
          })
        ).map((source) => ({ sessionFile: source.sourcePath, sessionId: source.sessionId })),
      readFreshness,
      isCacheStore,
      readCache: readCacheOrEmpty,
      scan: {
        pricingFingerprint: operation.pricingFingerprint,
        resolveCosts,
        readGeneration,
        readRows,
      },
      throwIfCancelled: checkProgress,
    });
  }
  if (operation.kind === "sessions") {
    return projectUsageCostSessionsInWorker({
      operation,
      sessionPaths: sessionPaths ?? [],
      access,
      readFreshness,
      readCache: readCacheOrEmpty,
      scan: {
        pricingFingerprint: operation.pricingFingerprint,
        resolveCosts,
        readGeneration,
        readRows,
      },
      throwIfCancelled: checkProgress,
    });
  }

  const readPage = (scope: UsageCostRollupPageScope) =>
    readCacheOrEmpty(
      (db) => readSessionCostUsageRollupPageInDatabase(db, scope),
      () => ({ rows: [], nextKey: undefined }),
    );
  async function* metadataPages(scope: UsageCostRollupPageScope) {
    let after: string | undefined;
    do {
      checkProgress();
      const page = await readPage({ ...scope, after });
      yield page.rows;
      after = page.nextKey;
    } while (after !== undefined);
  }
  async function readMetadata(key: string) {
    checkProgress();
    const receipt = refreshInputs?.rollupReceipt();
    const cached = refreshInputs?.readRollup(key, receipt);
    if (cached) {
      return cached.row;
    }
    const {
      rows: [row],
    } = await readPage({ key });
    if (row) {
      refreshInputs?.retainRollup(receipt, { row });
    }
    return row;
  }
  const decodeEnvelope = (row: SessionCostUsageRollupRow) =>
    decodeUsageCostRollupEnvelope(row.valueJson, operation.pricingFingerprint);
  const selectedFiles = operation.sessionFiles
    ? await resolveUsageCostTranscriptFiles(operation.sessionFiles, access)
    : [];

  const disappearedDuringScan: string[] = [];
  const requestedFiles = selectedFiles.filter((file) => file !== undefined);
  const sources = operation.sessionFiles
    ? []
    : await listUsageCountedTranscriptSources(location.agentId, {
        ...access,
        storePath: location.storePath,
        sessionsDir: operation.sessionsDir,
      });
  const sourcesByPath = new Map(
    sources.map((source) => [resolveUsageCostTranscriptSourcePath(source), source]),
  );
  // Read upgrade gaps before selecting expensive inputs; old live sources still own cache rows.
  const gapIds = operation.sessionFiles ? requestedFiles.map((file) => file.filePath) : undefined;
  const [quarterGaps, sourceUpdates, behind] = await readCacheOrEmpty<
    readonly [
      Set<string>,
      Map<string, number> | undefined,
      ReturnType<typeof listBehindSessionUsageSourcesInDatabase>,
    ]
  >(
    (db) => [
      listUsageCostQuarterGapsInDatabase(db, gapIds),
      readSessionUsageSourceUpdatesInDatabase(db, gapIds),
      operation.sessionFiles
        ? { rebuild: new Set<string>(), tails: [] }
        : listBehindSessionUsageSourcesInDatabase(db),
    ],
    () => [new Set<string>(), undefined, { rebuild: new Set<string>(), tails: [] }],
  );
  // Rows behind only by appended events catch up from `applied_seq` without a re-parse.
  if (behind.tails.length > 0) {
    await host("write-quarters", { quarters: [], usage: behind.tails }, []);
  }
  // Other lagging usage rows are gaps: rebuilt from a current rollup row, otherwise from the transcript.
  for (const key of behind.rebuild) {
    quarterGaps.add(key);
  }
  const minMtimeMs = operation.sessionFiles ? undefined : operation.startMs;
  const maxFiles =
    operation.maxFiles !== undefined &&
    Number.isFinite(operation.maxFiles) &&
    operation.maxFiles > 0
      ? Math.floor(operation.maxFiles)
      : undefined;
  const rebuildByPath = new Map(operation.rebuildRows?.map((row) => [row.key, row]));
  const currentSqlite = new Set<string>();
  if (sourcesByPath.size > 0) {
    for await (const rows of metadataPages({
      include: ({ key, updatedAt }) => {
        const source = sourcesByPath.get(key);
        if (source && sourceUpdates && sourceUpdates.get(key) !== updatedAt) {
          quarterGaps.add(key);
        }
        return (
          source?.kind === "sqlite" &&
          !quarterGaps.has(key) &&
          !rebuildByPath.has(key) &&
          (minMtimeMs === undefined || source.mtimeMs >= minMtimeMs)
        );
      },
    })) {
      for (const row of rows) {
        const source = sourcesByPath.get(row.key)!;
        const envelope = decodeEnvelope(row);
        const checkpoint = envelope?.checkpoint;
        if (
          source.kind === "sqlite" &&
          checkpoint?.kind === "sqlite" &&
          matchesUsageCostSqliteMutation(checkpoint, source) &&
          envelope?.projection &&
          row.bodyBytes === envelope.body.storedBytes
        ) {
          currentSqlite.add(row.key);
        }
      }
    }
  }
  // Sources whose usage rows lag their transcript, or that have none yet, go first.
  const lagging = new Set(
    [...sourcesByPath].flatMap(([key, source]) =>
      behind.rebuild.has(key) ||
      (source.kind === "sqlite" && sourceUpdates !== undefined && !sourceUpdates.has(key))
        ? [key]
        : [],
    ),
  );
  const selectedSources = [...sourcesByPath]
    .filter(
      ([key, source]) =>
        quarterGaps.has(key) ||
        (!currentSqlite.has(key) && (minMtimeMs === undefined || source.mtimeMs >= minMtimeMs)),
    )
    .toSorted(([left], [right]) => Number(lagging.has(right)) - Number(lagging.has(left)));
  const deferredSources = maxFiles ? selectedSources.splice(maxFiles) : [];
  const files = operation.sessionFiles
    ? requestedFiles
    : await readUsageCostTranscriptSourceStats(
        selectedSources.map(([, source]) => source),
        access,
      );
  const filesByPath = new Map(files.map((file) => [file.filePath, file]));
  const livePaths = new Set(sourcesByPath.keys());
  // Selected sources can disappear or change archive identity during expansion.
  // Reconcile before pruning; unexpected read errors have already aborted without writes.
  for (const [filePath] of selectedSources) {
    livePaths.delete(filePath);
  }
  for (const file of files) {
    livePaths.add(file.filePath);
  }
  const supersededArchiveKey = createSupersededArchiveKeyResolver([
    ...files,
    ...deferredSources.map(([filePath, source]) => ({ ...source, filePath })),
  ]);
  const unreadable = new Map<string, unknown>();
  const retainedArchiveKeys = new Set<string>();
  const missingArchiveRollups = new Map<string, string>();
  const remaining: typeof files = [];
  let changed = false;
  const pruner = createUsageCostRollupPruner((batch) =>
    host(
      "prune-rows",
      batch,
      batch.map((row) => row.value.buffer),
    ),
  );
  const prune = async (scope: UsageCostRollupPageScope) => {
    for await (const rows of metadataPages(scope)) {
      for (const row of rows) {
        await pruner.prune(row);
        changed = true;
      }
    }
  };
  let hasSupersededArchives = false;
  if (!operation.sessionFiles) {
    await prune({
      include: ({ key }) => {
        if (livePaths.has(key)) {
          return false;
        }
        if (supersededArchiveKey(key)) {
          hasSupersededArchives = true;
          return false;
        }
        return true;
      },
    });
    await pruner.flush();
  }
  // Lagging rows first: the batch deadline leaves the rest for the next batch.
  const ordered = [...filesByPath.values()].toSorted(
    (a, b) =>
      Number(lagging.has(b.filePath)) - Number(lagging.has(a.filePath)) ||
      a.size - b.size ||
      a.filePath.localeCompare(b.filePath),
  );
  const batchDeadline = maxFiles ? performance.now() + 10_000 : Infinity;
  let completedFiles = 0;
  let pending: UsageCostWorkerHostEffects["write"]["input"] = [];
  let pendingRollups: Array<Parameters<ReturnType<typeof usageRefreshInputs>["retainRollup"]>[1]> =
    [];
  let pendingTransfers: ArrayBuffer[] = [];
  let pendingBytes = 0;
  let pendingQuarters: UsageCostQuarterBackfillRow[] = [];
  let pendingUsageRows: SessionUsageRowsWrite[] = [];
  let pendingQuarterBytes = 0;
  let flushAt = performance.now() + 1_000;
  const flush = async () => {
    if (pendingQuarters.length > 0 || pendingUsageRows.length > 0) {
      const written = await host(
        "write-quarters",
        { quarters: pendingQuarters, usage: pendingUsageRows },
        pendingQuarters.map((row) => row.blob.buffer),
      );
      if (!written) {
        throw new Error("Usage quarter batch was not committed");
      }
      pendingQuarters = [];
      pendingUsageRows = [];
      pendingQuarterBytes = 0;
    }
    if (pending.length === 0) {
      return;
    }
    const written = await host("write", pending, pendingTransfers);
    if (!written) {
      throw new Error("Usage rollup batch was not committed");
    }
    const receipt = refreshInputs?.rollupReceipt();
    for (const rollup of pendingRollups) {
      refreshInputs?.retainRollup(receipt, rollup);
    }
    pending = [];
    pendingRollups = [];
    pendingTransfers = [];
    pendingBytes = 0;
    flushAt = performance.now() + 1_000;
  };
  for (const file of ordered) {
    const { filePath, sourcePath } = file;
    const old = minMtimeMs !== undefined && file.mtimeMs < minMtimeMs;
    if (old && !quarterGaps.has(filePath)) {
      continue;
    }
    const row = await readMetadata(filePath);
    if (
      operation.sessionFiles &&
      row &&
      sourceUpdates &&
      sourceUpdates.get(filePath) !== row.updatedAt
    ) {
      quarterGaps.add(filePath);
    }
    const archivePrefix =
      file.kind === "jsonl" && filePath !== sourcePath
        ? resolveSessionArchiveReadPathPrefix(sourcePath)
        : undefined;
    if (operation.sessionFiles && archivePrefix && !row) {
      missingArchiveRollups.set(filePath, archivePrefix);
    }
    const envelope = row && decodeEnvelope(row);
    const invalid = rebuildByPath.get(filePath);
    let rebuild =
      row &&
      ((invalid?.valueJson === row.valueJson && invalid.updatedAt === row.updatedAt) ||
        (row.bodyBytes !== undefined && envelope?.body.storedBytes !== row.bodyBytes));
    const checkpoint = envelope?.checkpoint;
    const outdated =
      rebuild ||
      (!isCarriedArchiveCurrent(checkpoint, file) &&
        (!envelope?.projection ||
          (operation.sessionFiles !== undefined && !envelope.includesTimedUsage) ||
          !isUsageCostRollupFresh({ checkpoint, file })));
    const backfill = !outdated && row && quarterGaps.has(filePath);
    if ((!outdated || old) && !backfill) {
      continue;
    }
    if (completedFiles > 0 && (completedFiles === maxFiles || performance.now() >= batchDeadline)) {
      remaining.push(file);
      continue;
    }
    if (backfill && row && envelope) {
      // One partition read derives both the packed quarter rows and the report table rows.
      const loaded = await loadRollupEntry(row, envelope);
      const derived =
        loaded.entry &&
        deriveUsageCostQuarterBackfill(row.key, {
          partitions: loaded.priorPartitions,
          quarterDates: loaded.priorQuarterDates,
        });
      if (loaded.entry && derived) {
        const { partitions, untimestampedRows } = partitionUsageCostRollup(
          loaded.entry,
          checkProgress,
        );
        pendingQuarters.push(...derived);
        pendingUsageRows.push({
          rollupId: row.key,
          pricingFingerprint: loaded.entry.pricingFingerprint,
          facts: encodeUsageCostRollupFacts(loaded.entry, row.updatedAt),
          updatedAt: row.updatedAt,
          months: partitions.map((partition) => ({ date: partition.date, rows: partition.rows })),
          replace: true,
          untimestamped: untimestampedRows,
        });
        pendingQuarterBytes += derived.reduce(
          (bytes, quarter) => bytes + quarter.blob.byteLength,
          0,
        );
        if (
          pendingQuarterBytes >= 1024 * 1024 ||
          pendingUsageRows.length >= 256 ||
          performance.now() >= flushAt
        ) {
          await flush();
        }
        changed = true;
        completedFiles++;
        continue;
      }
      // An undecodable partition rebuilds the session from its transcript.
      rebuild = true;
    }
    await host("refresh-session", { sessionFile: file.filePath });
    let previous: UsageCostRollupEntry | undefined;
    let priorPartitions: UsageCostPartition[] = [];
    let priorQuarterDates: ReadonlySet<string> = new Set();
    if (
      !rebuild &&
      row &&
      envelope?.includesTimedUsage &&
      canUseUsageCostRollupForPartial({ checkpoint: envelope.checkpoint, file })
    ) {
      ({
        entry: previous,
        priorPartitions,
        priorQuarterDates,
      } = await loadRollupEntry(row, envelope));
    }
    let entry: UsageCostRollupEntry;
    try {
      entry =
        previous &&
        !envelope?.projection &&
        isUsageCostRollupFresh({ checkpoint: previous.checkpoint, file })
          ? { ...previous, version: USAGE_COST_ROLLUP_VERSION }
          : await scanUsageCostRollupInWorker({
              file,
              previous,
              sqliteRollup: { kind: "quarters" },
              pricingFingerprint: operation.pricingFingerprint,
              resolveCosts,
              readGeneration,
              readRows,
              checkProgress,
            });
    } catch (error) {
      if (
        file.kind === "jsonl" &&
        error instanceof Error &&
        "path" in error &&
        error.path === sourcePath &&
        hasErrnoCode(error, "ENOENT")
      ) {
        disappearedDuringScan.push(sourcePath);
        retainedArchiveKeys.add(filePath);
        continue;
      }
      // Rescanning bytes that cannot be decoded cannot succeed; the rest of the batch commits.
      if (file.kind !== "jsonl" || !isSessionArchiveDecodeError(error)) {
        throw error;
      }
      unreadable.set(file.sourcePath, error);
      // Reports read only the current identity, so carry the last committed usage
      // to it; the checkpoint matches this file, so the archive is not rescanned
      // until its bytes change again.
      const kept =
        row ??
        (archivePrefix &&
          (
            await readPage({
              archive: { prefix: archivePrefix, currentKey: filePath },
              first: true,
            })
          ).rows[0]);
      const keptEnvelope = kept && decodeEnvelope(kept);
      const carried = kept && keptEnvelope && (await loadRollupEntry(kept, keptEnvelope)).entry;
      const carriedEntry = carried && carryUsageCostRollupToFile(carried, file);
      if (!carriedEntry) {
        retainedArchiveKeys.add(file.filePath);
        completedFiles++;
        continue;
      }
      entry = carriedEntry;
    }
    const { valueJson, blob, partitions, untimestampedRows } = partitionUsageCostRollup(
      entry,
      checkProgress,
    );
    // Without current report rows, every month rewrites so the rows cover the whole rollup.
    const replacePartitions =
      previous === undefined || !envelope?.projection || quarterGaps.has(file.filePath);
    const previousPartitions = new Map(
      priorPartitions.map((partition) => [partition.date, partition.valueJson]),
    );
    // Unchanged months still rewrite when their quarter row is missing or stale.
    const changedPartitions = partitions.filter(
      (partition) =>
        replacePartitions ||
        previousPartitions.get(partition.date) !== partition.valueJson ||
        !priorQuarterDates.has(partition.date),
    );
    const dates = new Set(partitions.map((partition) => partition.date));
    const removedDates = envelope?.projection?.dates.filter((date) => !dates.has(date)) ?? [];
    const value = new TextEncoder().encode(valueJson);
    const retainedBytes =
      2 * valueJson.length +
      blob.byteLength +
      partitions.reduce(
        (bytes, partition) => bytes + 2 * partition.valueJson.length + partition.blob.byteLength,
        0,
      );
    // Retained inputs keep partitions only; their committed quarter rows cover every date.
    const body =
      retainedBytes <= 8 * 1024 * 1024
        ? {
            blob,
            partitions: partitions.map(
              ({ quarters: _quarters, rows: _rows, ...partition }) => partition,
            ),
            quarterDates: dates,
          }
        : undefined;
    pendingBytes += value.byteLength + retainedBytes;
    pending.push({
      key: file.filePath,
      ...(archivePrefix && !unreadable.has(sourcePath) ? { sourcePath } : {}),
      value,
      blob,
      updatedAt: entry.scannedAt,
      partitions: changedPartitions,
      removedDates,
      replacePartitions,
      usage: {
        pricingFingerprint: entry.pricingFingerprint,
        facts: encodeUsageCostRollupFacts(entry, entry.scannedAt),
        untimestamped: untimestampedRows,
      },
    });
    pendingRollups.push({
      row: { key: file.filePath, valueJson, updatedAt: entry.scannedAt },
      body,
    });
    pendingTransfers.push(
      value.buffer,
      ...changedPartitions.flatMap((partition) =>
        partition.quarters ? [partition.quarters.blob.buffer] : [],
      ),
    );
    // Retained bodies stay in this worker; channel cloning copies only the
    // changed partitions sent to the host. Oversized bodies transfer ownership.
    if (!body) {
      pendingTransfers.push(
        blob.buffer,
        ...changedPartitions.map((partition) => partition.blob.buffer),
      );
    }
    // Bound retained bytes and writer occupancy; a single transcript may exceed
    // the byte/time limit.
    if (pending.length === 50 || pendingBytes >= 1024 * 1024 || performance.now() >= flushAt) {
      await flush();
    }
    changed = true;
    completedFiles++;
  }
  // Refresh completion (including a yielded batch) promises committed totals.
  await flush();
  const remainingPaths = new Set(remaining.map((file) => file.filePath));
  const unscanned = new Set([...remainingPaths, ...deferredSources.map(([filePath]) => filePath)]);
  const canPruneArchive = (key: string) => !retainedArchiveKeys.has(key) && !unscanned.has(key);
  if (operation.sessionFiles) {
    for (const [currentKey, prefix] of missingArchiveRollups) {
      if (canPruneArchive(currentKey)) {
        await prune({ archive: { prefix, currentKey } });
      }
    }
  } else if (hasSupersededArchives) {
    await prune({
      include: ({ key }) => {
        const current = supersededArchiveKey(key);
        return current !== undefined && !livePaths.has(key) && canPruneArchive(current);
      },
    });
  }
  await pruner.flush();
  await settleReadPacing();
  const refreshResult = {
    kind: "refresh" as const,
    changed,
    ...(disappearedDuringScan.length ? { disappearedDuringScan } : {}),
    ...(operation.sessionFiles && requestedFiles.length !== operation.sessionFiles.length
      ? { missingTranscripts: operation.sessionFiles.filter((_, index) => !selectedFiles[index]) }
      : {}),
  };
  const unreadableFiles = unreadable.size
    ? {
        unreadableFiles: [...unreadable].map(([sessionFile, error]) => ({
          sessionFile,
          message: formatErrorMessage(error),
        })),
      }
    : {};
  if (remaining.length === 0 && deferredSources.length === 0) {
    return { ...refreshResult, ...unreadableFiles };
  }
  return {
    ...refreshResult,
    ...unreadableFiles,
    // Keep every requested alias pending even when scanning deduplicated physical keys.
    remainingFiles: [
      ...(operation.sessionFiles
        ? requestedFiles.filter((file) => remainingPaths.has(file.filePath))
        : remaining
      ).map((file) => ({ sessionFile: file.sourcePath, rollupId: file.filePath })),
      ...deferredSources.map(([rollupId, source]) => ({
        sessionFile: source.sourcePath,
        rollupId,
      })),
    ],
  };
}

export function usageCostWorkerFailure(
  error: unknown,
): Extract<UsageCostWorkerReply, { ok: false }> {
  return {
    ok: false,
    error: {
      message: toErrorObject(error, "Usage cost worker failed").message,
      error: encodeOpenClawStateWorkerError(error, { includeOrdinary: true }),
    },
  };
}
