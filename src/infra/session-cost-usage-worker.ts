import { getHeapStatistics } from "node:v8";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import type { WorkerTaskControl } from "@openclaw/worker-runtime/worker";
import {
  isSessionArchiveDecodeError,
  resolveSessionArchiveReadPathPrefix,
} from "../config/sessions/archive-compression.js";
import {
  formatSqliteSessionFileMarker,
  parseSqliteSessionFileMarker,
  type SqliteSessionFileMarker,
} from "../config/sessions/legacy-sqlite-marker.js";
import { SessionTranscriptColdError } from "../config/sessions/session-transcript-cold-error.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import { encodeOpenClawStateWorkerError } from "../state/openclaw-state-worker-error.js";
import { hasErrnoCode } from "./errno.js";
import { formatErrorMessage } from "./errors.js";
import {
  readSessionCostUsageRollupPageInDatabase,
  readSessionCostUsageRollupBodyInDatabase,
  visitLegacyUsageFileRollups,
  type SessionCostUsageRollupRow,
  type UsageCostRollupPageScope,
} from "./session-cost-usage-cache.kernel.js";
import {
  createUsageArchiveIndex,
  matchesUsageArchiveSource,
  listUsageCountedTranscriptFiles,
  listUsageCountedTranscriptSources,
  readUsageCostTranscriptSourceStats,
  resolveUsageCostTranscriptFiles,
  resolveUsageCostTranscriptPaths,
  resolveUsageCostTranscriptSourcePath,
  selectUsageCostSources,
  usageCostTranscriptSourceFile,
} from "./session-cost-usage-collection.js";
import { USAGE_CACHE_READ_BYTES, UsageMemoryLimitError } from "./session-cost-usage-expressions.js";
import { readForkRecountCompleteInDatabase } from "./session-cost-usage-fork-recount.worker.js";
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
  readBehindSessionUsageSourcesPageInDatabase,
  readNonSqliteSessionUsageUpdatesInDatabase,
  readSessionCostUsageRollupWithPartitionsInDatabase,
  readSessionUsageArchiveUpdatesInDatabase,
  readSessionUsageSourceCheckpointsInDatabase,
  readSessionUsageSourceFactsInDatabase,
  readSessionUsageSourceRowsInDatabase,
  readSessionUsageSourceUpdatesInDatabase,
  readUsageFileKeysInRange,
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
  sameUsageCostSqliteRewrite,
  usageRefreshInputs,
} from "./session-cost-usage-refresh-inputs.worker.js";
import {
  canUseUsageCostRollupForPartial,
  decodeUsageCostRollupEnvelope,
  decodeUsageCostRollupFacts,
  encodeUsageCostRollupFacts,
  type UsageCostRollupEnvelope,
  isUsageCostRollupFresh,
  USAGE_COST_ROLLUP_VERSION,
  USAGE_COST_UNPRICED_FINGERPRINT,
  type UsageCostRollupEntry,
} from "./session-cost-usage-rollup-codec.js";
import type { UsageCostTail } from "./session-cost-usage-rollup-scan.js";
import { createSessionUsageRollupData } from "./session-cost-usage-rollup.js";
import { sessionUsageRollupFromRows } from "./session-cost-usage-rows.js";
import { projectUsageCostQuartersInWorker } from "./session-cost-usage-worker-overview.js";
import {
  carryUsageCostRollupToFile,
  isCarriedArchiveCurrent,
  loadUsageCostRollupEntry,
  createUsageCostRollupPruner,
} from "./session-cost-usage-worker-prune.js";
import {
  createUsageCostWorkerPriceResolver,
  createUsageCostTranscriptReader,
  rescanJsonlQuarterLatency,
  scanUsageCostRollupInWorker,
  USAGE_REPLAY_BYTES,
  UsageReplayBudgetDeferredError,
} from "./session-cost-usage-worker-refresh.js";
import { projectUsageCostSessionsInWorker } from "./session-cost-usage-worker-report.js";
import type {
  UsageCostPendingFile,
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

function usageHeapBudgetExceeded(): boolean {
  const { used_heap_size, heap_size_limit } = getHeapStatistics();
  // Node V8 lazily defers major GC past 50% of heap_size_limit, so checking at 80% avoids
  // aborting warm reused workers on uncollected garbage while keeping headroom before OOM.
  return used_heap_size > heap_size_limit * 0.8;
}

function usageBackgroundYieldHeapExceeded(): boolean {
  const { used_heap_size, heap_size_limit } = getHeapStatistics();
  return used_heap_size > heap_size_limit * 0.65;
}

export async function executeUsageCostWorker(
  input: UsageCostWorkerInput,
  channel: WorkerTaskChannel,
  control: WorkerTaskControl,
  readDatabase: ReadDatabase,
): Promise<UsageCostWorkerResult> {
  const checkProgress = () => {
    control.throwIfCancelled();
    if (usageHeapBudgetExceeded()) {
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
  const collectionAccess = createUsageCostCollectionAccess({
    input,
    target,
    readStore,
    yieldRead,
    readCheckpoints: async (markers) => {
      if (operation.kind !== "refresh") {
        return [];
      }
      checkProgress();
      const keys = markers.map((marker) => {
        const database = target(marker.agentId, marker.storePath);
        return formatSqliteSessionFileMarker({ ...marker, storePath: database.path });
      });
      const sources = await readCacheOrEmpty(
        (db) => readSessionUsageSourceCheckpointsInDatabase(db, keys),
        () => undefined,
      );
      const checkpoints = [];
      for (const key of keys) {
        const source = sources?.get(key);
        const row = sources ? undefined : await readMetadata(key);
        const checkpoint = source?.factsValid
          ? decodeUsageCostRollupFacts(
              source.rollupFacts,
              source.updatedAt,
              operation.pricingFingerprint,
            )?.checkpoint
          : row && decodeEnvelope(row)?.checkpoint;
        if (
          checkpoint?.kind !== "sqlite" ||
          !Number.isSafeInteger(checkpoint.eventCount) ||
          checkpoint.eventCount < 0 ||
          !Number.isSafeInteger(checkpoint.maxSeq) ||
          !Number.isSafeInteger(checkpoint.size) ||
          checkpoint.size < 0 ||
          (source &&
            (source.appliedSeq === null ||
              !Number.isSafeInteger(source.appliedSeq) ||
              source.appliedSeq < checkpoint.maxSeq ||
              source.checkpointMtimeMs === null ||
              (source.appliedSeq > checkpoint.maxSeq
                ? source.checkpointMtimeMs !== checkpoint.mtimeMs
                : !matchesUsageCostSqliteMutation(checkpoint, {
                    mtimeMs: source.checkpointMtimeMs,
                    generation: source.checkpointGeneration,
                  }))))
        ) {
          checkpoints.push(undefined);
          continue;
        }
        const { eventCount, maxSeq, size, mtimeMs, generation, rewriteUpdatedAtMs } = checkpoint;
        checkpoints.push({
          eventCount,
          maxSeq,
          size,
          mtimeMs,
          generation,
          rewriteUpdatedAtMs,
          appliedSeq: source?.appliedSeq ?? maxSeq,
        });
      }
      return checkpoints;
    },
  });
  const { access, readFacts, readFreshness, readLiveForks } = collectionAccess;
  if (operation.kind === "logs" || operation.kind === "timeseries") {
    const { readUsageDetailInWorker } = await import("./session-cost-usage-details.worker.js");
    let sessionFile = operation.sessionFile;
    if (!parseSqliteSessionFileMarker(sessionFile)) {
      const [selected] = await resolveUsageCostTranscriptFiles([sessionFile], access);
      if (!selected) {
        return operation.kind === "logs"
          ? { kind: "logs", logs: [] }
          : { kind: "timeseries", timeseries: { sessionId: operation.sessionId, points: [] } };
      }
      sessionFile = selected.sourcePath;
    }
    return readUsageDetailInWorker({
      operation: { ...operation, sessionFile },
      target,
      readDatabase,
      env,
      control,
      resolveCosts: createUsageCostWorkerPriceResolver((pairs) => host("pricing", pairs), 4096),
    });
  }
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
    const database = input.stores.find(
      (entry) => entry.agentId === marker.agentId && entry.storePath === marker.storePath,
    )?.database;
    return (
      database && database.path === cacheDatabase.path && database.agentId === cacheDatabase.agentId
    );
  };
  if (operation.kind === "latency") {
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
    const uncovered =
      operation.kind === "summary" && operation.recheckArchives?.length
        ? new Set(operation.recheckArchives)
        : undefined;
    const result = await projectUsageCostQuartersInWorker({
      operation,
      access,
      inventory: async () =>
        (
          await listUsageCountedTranscriptSources(location.agentId, {
            ...access,
            storePath: location.storePath,
          })
        ).map((source) => {
          uncovered?.delete(source.sessionId ?? source.sourcePath);
          return { sessionFile: source.sourcePath, sessionId: source.sessionId };
        }),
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
    return result.kind === "summary" && uncovered?.size
      ? { ...result, archiveCoverageLost: true }
      : result;
  }
  if (operation.kind === "sessions") {
    const result = await projectUsageCostSessionsInWorker({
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
    if (result.kind === "sessions" && sessionPaths?.includes(undefined)) {
      result.missingSessionIndexes = sessionPaths.flatMap((file, index) =>
        file === undefined ? [index] : [],
      );
    }
    return result;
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
  const missingArchivePaths = new Map<string, string | undefined>();
  const selectedFiles = operation.sessionFiles
    ? await resolveUsageCostTranscriptFiles(operation.sessionFiles, {
        ...access,
        deferredArchives: operation.deferredArchives,
        missingArchivePaths,
      })
    : [];

  const disappearedDuringScan = new Set<string>();
  const requestedFiles = selectedFiles.filter((file) => file !== undefined);
  const sources = operation.sessionFiles
    ? []
    : await listUsageCountedTranscriptSources(location.agentId, {
        ...access,
        storePath: location.storePath,
        sessionsDir: operation.sessionsDir,
      });
  type Source = (typeof sources)[number];
  const sourcesByPath = new Map<string, Source>();
  for (const source of sources) {
    sourcesByPath.set(resolveUsageCostTranscriptSourcePath(source), source);
  }
  const gapIds = operation.sessionFiles ? requestedFiles.map((file) => file.filePath) : undefined;
  const minMtimeMs = operation.sessionFiles ? undefined : operation.startMs;
  const sqliteSourcesForFullRefresh = operation.sessionFiles
    ? []
    : [...sourcesByPath.entries()].filter(
        ([, source]) =>
          source.kind === "sqlite" && (minMtimeMs === undefined || source.mtimeMs >= minMtimeMs),
      );
  const [quarterGaps, legacyUpdates, initialSqliteCheckpoints, fullRefreshSqlite] =
    await readCacheOrEmpty(
      (db) => {
        if (gapIds !== undefined) {
          const checkpoints = readSessionUsageSourceCheckpointsInDatabase(db, gapIds, {
            includeFacts: true,
          });
          if (checkpoints !== undefined) {
            return [new Set<string>(), undefined, checkpoints, undefined] as const;
          }
        } else {
          const currentSources = new Set<string>();
          const hasEligibleJsonlSources = [...sourcesByPath.values()].some(
            (source) =>
              source.kind === "jsonl" && (minMtimeMs === undefined || source.mtimeMs >= minMtimeMs),
          );
          const nonSqliteUpdates = readNonSqliteSessionUsageUpdatesInDatabase(
            db,
            checkProgress,
            hasEligibleJsonlSources
              ? (key, updatedAt, rollupFacts) => {
                  const source = sourcesByPath.get(key);
                  if (
                    source?.kind !== "jsonl" ||
                    (minMtimeMs !== undefined && source.mtimeMs < minMtimeMs)
                  ) {
                    return;
                  }
                  const facts = decodeUsageCostRollupFacts(
                    rollupFacts,
                    updatedAt,
                    operation.pricingFingerprint,
                  );
                  if (!facts) {
                    return;
                  }
                  const file = usageCostTranscriptSourceFile(source);
                  if (
                    isCarriedArchiveCurrent(facts.checkpoint, file) ||
                    (facts.includesTimedUsage &&
                      isUsageCostRollupFresh({ checkpoint: facts.checkpoint, file }))
                  ) {
                    currentSources.add(key);
                  }
                }
              : undefined,
          );
          if (nonSqliteUpdates !== undefined) {
            const missingSqlite = new Set<string>();
            for (let index = 0; index < sqliteSourcesForFullRefresh.length; index += 500) {
              checkProgress();
              const batch = sqliteSourcesForFullRefresh.slice(index, index + 500);
              const checkpoints = readSessionUsageSourceCheckpointsInDatabase(
                db,
                batch.map(([key]) => key),
                { includeFacts: false },
              );
              for (const [key, source] of batch) {
                const cp = checkpoints?.get(key);
                if (!cp) {
                  missingSqlite.add(key);
                  continue;
                }
                if (
                  cp.timed === 1 &&
                  (cp.pricingFingerprint === operation.pricingFingerprint ||
                    cp.pricingFingerprint === USAGE_COST_UNPRICED_FINGERPRINT) &&
                  cp.checkpointMtimeMs !== null &&
                  matchesUsageCostSqliteMutation(
                    {
                      mtimeMs: cp.checkpointMtimeMs,
                      generation: cp.checkpointGeneration ?? undefined,
                    },
                    source,
                  ) &&
                  cp.factsValid
                ) {
                  currentSources.add(key);
                }
              }
            }
            return [
              new Set<string>(),
              undefined,
              undefined,
              { currentSources, missingSqlite, nonSqliteUpdates },
            ] as const;
          }
        }
        return [
          listUsageCostQuarterGapsInDatabase(db, gapIds),
          readSessionUsageSourceUpdatesInDatabase(db, gapIds),
          undefined,
          undefined,
        ] as const;
      },
      () => [new Set<string>(), undefined, undefined, undefined] as const,
    );
  const usesSqliteUsageTables =
    initialSqliteCheckpoints !== undefined || fullRefreshSqlite !== undefined;
  const behindRebuild = new Set<string>();
  if (!operation.sessionFiles) {
    let after: number | undefined = 0;
    while (after !== undefined) {
      control.throwIfCancelled();
      const cursor: number = after;
      const page: ReturnType<typeof readBehindSessionUsageSourcesPageInDatabase> =
        await readCacheOrEmpty<ReturnType<typeof readBehindSessionUsageSourcesPageInDatabase>>(
          (db) => readBehindSessionUsageSourcesPageInDatabase(db, cursor, 50),
          () => ({ rebuild: [], tails: [] }),
        );
      for (const key of page.rebuild) {
        behindRebuild.add(key);
        quarterGaps.add(key);
      }
      if (page.tails.length > 0) {
        await host("write-quarters", { quarters: [], usage: page.tails });
      }
      after = page.next;
    }
  }
  const maxFiles =
    operation.maxFiles !== undefined &&
    Number.isFinite(operation.maxFiles) &&
    operation.maxFiles > 0
      ? Math.floor(operation.maxFiles)
      : undefined;
  const rebuildByPath = new Map(operation.rebuildRows?.map((row) => [row.key, row]));
  const currentSources = new Set<string>();
  const archiveIndex = createUsageArchiveIndex(
    operation.sessionFiles
      ? requestedFiles.map((file) => [file.filePath, file] as const)
      : sourcesByPath,
  );
  const supersededArchiveKey = archiveIndex?.currentKey;
  const archiveUpdates =
    usesSqliteUsageTables && archiveIndex
      ? operation.sessionFiles
        ? await readCacheOrEmpty(
            (db) => readSessionUsageArchiveUpdatesInDatabase(db, archiveIndex, checkProgress),
            () => new Map<string, number>(),
          )
        : fullRefreshSqlite?.nonSqliteUpdates
      : undefined;
  const archiveUpdatedAt = (entry: number | { updatedAt: number }) =>
    typeof entry === "number" ? entry : entry.updatedAt;
  if (archiveUpdates) {
    for (const [key, entry] of archiveUpdates) {
      if (!key.startsWith("sqlite:")) {
        archiveIndex?.remember(key, archiveUpdatedAt(entry));
      }
    }
  }
  if (sourcesByPath.size > 0 || supersededArchiveKey) {
    if (fullRefreshSqlite !== undefined) {
      for (const key of fullRefreshSqlite.currentSources) {
        if (!behindRebuild.has(key) && !rebuildByPath.has(key)) {
          currentSources.add(key);
        }
      }
    } else if (!usesSqliteUsageTables) {
      for await (const rows of metadataPages({
        include: ({ key, updatedAt }) => {
          archiveIndex?.remember(key, updatedAt);
          const source = sourcesByPath.get(key);
          if (source && legacyUpdates && legacyUpdates.get(key) !== updatedAt) {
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
            currentSources.add(row.key);
          }
        }
      }
    }
  }
  const forkRecount =
    operation.sessionFiles && !operation.forkRecount
      ? undefined
      : await listForksToRecount(operation.forkRecount);
  async function listForksToRecount(
    outstanding: readonly string[] | undefined,
  ): Promise<Set<string> | undefined> {
    const complete = await readCacheOrEmpty<boolean | undefined>(
      readForkRecountCompleteInDatabase,
      () => undefined,
    );
    if (complete === true || (complete === undefined && !outstanding)) {
      return undefined;
    }
    if (outstanding) {
      return new Set(outstanding);
    }
    const keys: string[] = [];
    const markers: SqliteSessionFileMarker[] = [];
    for (const [key, source] of sourcesByPath) {
      const marker = source.kind === "sqlite" ? parseSqliteSessionFileMarker(key) : undefined;
      if (marker) {
        keys.push(key);
        markers.push(marker);
      }
    }
    const live = await readLiveForks(markers, true);
    return new Set(keys.filter((_key, index) => live[index]));
  }
  const lagging = new Set<string>();
  const oldFiles: string[] = [];
  for (const [key, source] of sourcesByPath) {
    const missingSqlite =
      fullRefreshSqlite !== undefined
        ? fullRefreshSqlite.missingSqlite.has(key)
        : initialSqliteCheckpoints !== undefined
          ? !initialSqliteCheckpoints.has(key)
          : legacyUpdates !== undefined && !legacyUpdates.has(key);
    if (behindRebuild.has(key) || (source.kind === "sqlite" && missingSqlite)) {
      lagging.add(key);
    }
    const knownJsonl =
      fullRefreshSqlite !== undefined
        ? fullRefreshSqlite.nonSqliteUpdates.has(key)
        : (initialSqliteCheckpoints ?? legacyUpdates)?.has(key);
    if (
      minMtimeMs !== undefined &&
      source.kind === "jsonl" &&
      source.mtimeMs < minMtimeMs &&
      knownJsonl
    ) {
      oldFiles.push(key);
    }
  }
  const overlapping =
    oldFiles.length && minMtimeMs !== undefined
      ? await readCacheOrEmpty(
          (db) => readUsageFileKeysInRange(db, oldFiles, minMtimeMs, checkProgress),
          () => new Set<string>(),
        )
      : undefined;
  const needsArchiveCheck = (key: string) => archiveIndex?.hasPrior(key) || overlapping?.has(key);
  const selectedSources: Array<[string, Source]> = [];
  for (const entry of sourcesByPath) {
    const [key, source] = entry;
    if (
      forkRecount?.has(key) ||
      needsArchiveCheck(key) ||
      quarterGaps.has(key) ||
      (!currentSources.has(key) && (minMtimeMs === undefined || source.mtimeMs >= minMtimeMs))
    ) {
      selectedSources.push(entry);
    }
  }
  selectedSources.sort(
    ([left], [right]) =>
      Number(forkRecount?.has(right) ?? false) - Number(forkRecount?.has(left) ?? false) ||
      Number(lagging.has(right)) - Number(lagging.has(left)),
  );
  const deferredSources = maxFiles ? selectedSources.splice(maxFiles) : [];
  if (forkRecount && operation.forkRecount) {
    const batch = operation.sessionFiles
      ? requestedFiles.map((file) => file.filePath)
      : selectedSources.map(([key]) => key);
    const carried = batch.flatMap((key) => {
      const marker = forkRecount.has(key) ? parseSqliteSessionFileMarker(key) : undefined;
      return marker ? [{ key, marker }] : [];
    });
    const live = await readLiveForks(
      carried.map(({ marker }) => marker),
      false,
    );
    carried.forEach(({ key }, index) => {
      if (!live[index]) {
        forkRecount.delete(key);
      }
    });
  }
  const files = operation.sessionFiles
    ? requestedFiles
    : await readUsageCostTranscriptSourceStats(
        selectedSources.map(([, source]) => source),
        access,
      );
  const filesByPath = selectUsageCostSources(files, (file) => file.filePath);
  const livePaths = new Set(sourcesByPath.keys());
  for (const [filePath] of selectedSources) {
    livePaths.delete(filePath);
  }
  for (const file of files) {
    livePaths.add(file.filePath);
  }
  const unreadable = new Map<string, unknown>();
  const unreadableRollups = new Set<string>();
  const retainedArchiveKeys = new Set<string>();
  const remaining: typeof files = [];
  const tailWrites = new Map<string, { file: (typeof files)[number]; updatedAt: number }>();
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
  if (!operation.sessionFiles) {
    if (fullRefreshSqlite !== undefined) {
      for (const [key, updatedAt] of fullRefreshSqlite.nonSqliteUpdates) {
        if (livePaths.has(key) || supersededArchiveKey?.(key)) {
          continue;
        }
        await pruner.prune({ key, valueJson: "", updatedAt });
        changed = true;
      }
    } else {
      await prune({ include: ({ key }) => !livePaths.has(key) && !supersededArchiveKey?.(key) });
    }
    await pruner.flush();
  }
  const ordered = [...filesByPath.values()].toSorted(
    (a, b) =>
      Number(forkRecount?.has(b.filePath) ?? false) -
        Number(forkRecount?.has(a.filePath) ?? false) ||
      Number(lagging.has(b.filePath)) - Number(lagging.has(a.filePath)) ||
      (a.size ?? Infinity) - (b.size ?? Infinity) ||
      a.filePath.localeCompare(b.filePath),
  );
  const sqliteCheckpoints =
    initialSqliteCheckpoints ??
    (fullRefreshSqlite !== undefined && ordered.length > 0
      ? await readCacheOrEmpty(
          (db) =>
            readSessionUsageSourceCheckpointsInDatabase(
              db,
              ordered.map((file) => file.filePath),
              { includeFacts: true },
            ),
          () => undefined,
        )
      : fullRefreshSqlite !== undefined
        ? new Map()
        : undefined);
  const batchDeadline = maxFiles ? performance.now() + 10_000 : Infinity;
  let attemptedFiles = 0;
  const replayBudget = operation.background
    ? { remainingBytes: USAGE_REPLAY_BYTES, allowOversize: true }
    : undefined;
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
  let checkedLegacy = false;
  const recounted = new Set<string>();
  for (const file of ordered) {
    const { filePath, sourcePath } = file;
    const recount = forkRecount?.has(filePath) === true;
    const old =
      minMtimeMs !== undefined && file.mtimeMs < minMtimeMs && !needsArchiveCheck(filePath);
    if (old && !quarterGaps.has(filePath) && !recount) {
      continue;
    }
    if (operation.background && attemptedFiles > 0 && usageBackgroundYieldHeapExceeded()) {
      remaining.push(file);
      continue;
    }
    const row = sqliteCheckpoints !== undefined ? undefined : await readMetadata(filePath);
    const sqliteCheckpoint = sqliteCheckpoints?.get(filePath);
    const sqliteFactsText =
      sqliteCheckpoint === undefined
        ? null
        : sqliteCheckpoint.rollupFacts !== null
          ? sqliteCheckpoint.rollupFacts
          : sqliteCheckpoint.factsValid
            ? await readCacheOrEmpty(
                (db) => readSessionUsageSourceFactsInDatabase(db, filePath),
                () => null,
              )
            : null;
    const sqliteFacts = sqliteCheckpoint
      ? decodeUsageCostRollupFacts(
          sqliteFactsText,
          sqliteCheckpoint.updatedAt,
          operation.pricingFingerprint,
        )
      : undefined;
    if (
      operation.sessionFiles &&
      row &&
      legacyUpdates &&
      legacyUpdates.get(filePath) !== row.updatedAt
    ) {
      quarterGaps.add(filePath);
    }
    const archive = file.kind === "jsonl" && filePath !== sourcePath;
    const envelope = row && decodeEnvelope(row);
    const invalid = rebuildByPath.get(filePath);
    let rebuild =
      recount ||
      (row &&
        ((invalid?.valueJson === row.valueJson && invalid.updatedAt === row.updatedAt) ||
          (row.bodyBytes !== undefined && envelope?.body.storedBytes !== row.bodyBytes)));
    const checkpoint = sqliteFacts?.checkpoint ?? envelope?.checkpoint;
    const isFreshRollup = (
      cp: Parameters<typeof isUsageCostRollupFresh>[0]["checkpoint"],
    ): boolean =>
      isUsageCostRollupFresh({ checkpoint: cp, file }) && sameUsageCostSqliteRewrite(cp, file);
    const carriedCurrent = isCarriedArchiveCurrent(checkpoint, file);
    const outdated =
      sqliteCheckpoints !== undefined
        ? recount ||
          behindRebuild.has(filePath) ||
          !sqliteFacts ||
          (!carriedCurrent && (!sqliteFacts.includesTimedUsage || !isFreshRollup(checkpoint)))
        : rebuild ||
          (!carriedCurrent &&
            (!envelope?.projection ||
              (operation.sessionFiles !== undefined && !envelope.includesTimedUsage) ||
              !isFreshRollup(checkpoint)));
    const backfill = !outdated && row && quarterGaps.has(filePath);
    if ((!outdated || old) && !backfill && !recount) {
      if (carriedCurrent && operation.sessionFiles) {
        unreadableRollups.add(filePath);
      }
      continue;
    }
    if (
      attemptedFiles > 0 &&
      (remaining.length > 0 ||
        attemptedFiles === maxFiles ||
        performance.now() >= batchDeadline ||
        (replayBudget &&
          (file.size === undefined
            ? replayBudget.remainingBytes <= 0
            : file.size > replayBudget.remainingBytes)))
    ) {
      remaining.push(file);
      continue;
    }
    attemptedFiles++;
    if (replayBudget) {
      replayBudget.allowOversize = attemptedFiles === 1;
      if (file.kind === "jsonl") {
        replayBudget.remainingBytes -= file.size;
      }
    }
    if (backfill && row && envelope) {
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
        if (carriedCurrent && operation.sessionFiles) {
          unreadableRollups.add(filePath);
        }
        continue;
      }
      rebuild = true;
    }
    await host("refresh-session", {
      sessionFile: filePath,
      ...(archive ? { sourcePath } : {}),
    });
    const loadSqliteRollupEntry = async (
      key: string,
    ): Promise<UsageCostRollupEntry | undefined> => {
      const loaded = await readCacheOrEmpty(
        (db) =>
          readSessionUsageSourceRowsInDatabase(db, {
            rollupKeys: [key],
            pricingFingerprint: operation.pricingFingerprint,
            includeUntimestamped: true,
            budget: {
              remainingBytes: USAGE_CACHE_READ_BYTES,
              deferredPaths: new Set(),
              deferredMetadata: new Map(),
            },
            throwIfCancelled: checkProgress,
          }),
        () => new Map(),
      );
      const sourceEntry = loaded.get(key);
      if (!sourceEntry) {
        return undefined;
      }
      const rollup = sessionUsageRollupFromRows(sourceEntry.rows);
      if (
        sourceEntry.facts.lastUserTimestamp !== undefined &&
        sourceEntry.facts.lastUserTimestamp !== null
      ) {
        rollup.lastUserTimestamp = sourceEntry.facts.lastUserTimestamp;
      }
      return {
        version: USAGE_COST_ROLLUP_VERSION,
        pricingFingerprint: sourceEntry.facts.pricingFingerprint,
        scannedAt: sourceEntry.facts.scannedAt,
        parsedRecords: 0,
        countedRecords: 0,
        checkpoint: sourceEntry.facts.checkpoint,
        rollup,
      };
    };
    let previous: UsageCostRollupEntry | undefined;
    let tail: UsageCostTail | undefined;
    let priorPartitions: UsageCostPartition[] = [];
    let priorQuarterDates: ReadonlySet<string> = new Set();
    if (sqliteCheckpoints !== undefined) {
      const canResumeFromTables =
        file.kind === "jsonl"
          ? sqliteFacts?.lastUserTimestamp !== undefined
          : sqliteFacts?.checkpoint.kind === "sqlite" &&
            sqliteCheckpoint?.appliedSeq === sqliteFacts.checkpoint.maxSeq;
      if (
        canResumeFromTables &&
        !rebuild &&
        sqliteFacts?.includesTimedUsage &&
        canUseUsageCostRollupForPartial({ checkpoint: sqliteFacts.checkpoint, file })
      ) {
        previous = await loadSqliteRollupEntry(filePath);
      } else if (
        sqliteFacts?.checkpoint.kind === "sqlite" &&
        sqliteFacts.includesTimedUsage &&
        sqliteFacts.lastUserTimestamp !== undefined &&
        !rebuild &&
        (sqliteCheckpoint?.appliedSeq ?? -1) >= (file.maxSeq ?? 0) &&
        canUseUsageCostRollupForPartial({ checkpoint: sqliteFacts.checkpoint, file })
      ) {
        const rollup = createSessionUsageRollupData();
        rollup.lastUserTimestamp = sqliteFacts.lastUserTimestamp ?? undefined;
        previous = {
          version: USAGE_COST_ROLLUP_VERSION,
          pricingFingerprint: sqliteFacts.pricingFingerprint,
          scannedAt: sqliteFacts.scannedAt,
          parsedRecords: 0,
          countedRecords: 0,
          checkpoint: {
            ...sqliteFacts.checkpoint,
            generation: sqliteCheckpoint?.checkpointGeneration ?? undefined,
            rewriteUpdatedAtMs: file.rewriteUpdatedAtMs,
          },
          rollup,
        };
        tail = { costs: [] };
      }
    } else if (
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
    const rowCheckpoint =
      file.kind === "jsonl" &&
      sqliteCheckpoints !== undefined &&
      previous?.checkpoint.kind === "jsonl"
        ? previous.checkpoint
        : undefined;
    const rowLatencyCounts =
      rowCheckpoint && previous
        ? new Map(
            Object.entries(previous.rollup.buckets).flatMap(([key, bucket]) =>
              bucket.latency.count > 0 ? [[key, bucket.latency.count] as const] : [],
            ),
          )
        : undefined;
    const scanInput = {
      file,
      sqliteRollup: { kind: "quarters" } as const,
      pricingFingerprint: operation.pricingFingerprint,
      resolveCosts,
      readGeneration,
      readRows,
      replayBudget,
      verifyReplay: (...args: Parameters<typeof collectionAccess.verifyReplay>) =>
        collectionAccess.verifyReplay(...args),
      refreshReplay: (...args: Parameters<typeof collectionAccess.refreshReplay>) =>
        collectionAccess.refreshReplay(...args),
      checkProgress,
    };
    const scan = (from: UsageCostRollupEntry | undefined) =>
      scanUsageCostRollupInWorker({ ...scanInput, previous: from, tail });
    let entry: UsageCostRollupEntry;
    try {
      entry =
        previous && !envelope?.projection && isFreshRollup(previous.checkpoint)
          ? { ...previous, version: USAGE_COST_ROLLUP_VERSION }
          : await scan(previous);
      if (tail?.reordered) {
        entry = await scan(undefined);
      }
      const extended = [...(rowLatencyCounts ?? [])].flatMap(([key, count]) =>
        entry.rollup === previous?.rollup && entry.rollup.buckets[key]?.latency.count !== count
          ? [Number(key)]
          : [],
      );
      if (
        rowCheckpoint &&
        extended.length > 0 &&
        !(await rescanJsonlQuarterLatency({
          ...scanInput,
          entry,
          endOffset: rowCheckpoint.parsedOffset,
          quarterStartMs: Math.min(...extended),
        }))
      ) {
        entry = await scan(undefined);
      }
    } catch (error) {
      if (error instanceof UsageReplayBudgetDeferredError) {
        remaining.push(file);
        continue;
      }
      if (
        file.kind === "jsonl" &&
        error instanceof Error &&
        "path" in error &&
        error.path === sourcePath &&
        hasErrnoCode(error, "ENOENT")
      ) {
        disappearedDuringScan.add(sourcePath);
        retainedArchiveKeys.add(filePath);
        continue;
      }
      if (file.kind === "sqlite" && error instanceof SessionTranscriptColdError) {
        unreadableRollups.add(filePath);
        unreadable.set(
          file.sourcePath,
          "Its history is not in the database and it has no cold archive record. To recover it, restore the agent database and its cold/ directory from a verified backup.",
        );
        continue;
      }
      if (file.kind !== "jsonl" || !isSessionArchiveDecodeError(error)) {
        throw error;
      }
      unreadableRollups.add(filePath);
      unreadable.set(file.sourcePath, error);
      if (!checkedLegacy && archiveIndex && sqliteCheckpoints !== undefined) {
        await readCacheOrEmpty(
          (db) =>
            visitLegacyUsageFileRollups(
              db,
              (key, updatedAt) => {
                if (!archiveUpdates?.has(key)) {
                  archiveIndex.remember(key, updatedAt);
                }
              },
              checkProgress,
            ),
          () => undefined,
        );
        checkedLegacy = true;
      }
      const selectedUpdatedAt =
        checkpoint?.kind === "jsonl" && matchesUsageArchiveSource(checkpoint, file)
          ? (sqliteCheckpoint?.updatedAt ?? row?.updatedAt)
          : undefined;
      let carriedEntry: UsageCostRollupEntry | undefined;
      for (const key of archiveIndex?.recoveryKeys(filePath, selectedUpdatedAt) ?? [filePath]) {
        checkProgress();
        let carried: UsageCostRollupEntry | undefined;
        if (sqliteCheckpoints !== undefined && (key !== filePath || sqliteCheckpoint)) {
          carried = await loadSqliteRollupEntry(key);
        }
        if (!carried) {
          const kept = key === filePath && row ? row : await readMetadata(key);
          const keptEnvelope = kept && decodeEnvelope(kept);
          carried =
            kept && keptEnvelope ? (await loadRollupEntry(kept, keptEnvelope)).entry : undefined;
        }
        carriedEntry = carried && carryUsageCostRollupToFile(carried, file);
        if (carriedEntry) {
          break;
        }
      }
      if (!carriedEntry) {
        retainedArchiveKeys.add(file.filePath);
        continue;
      }
      entry = carriedEntry;
    }
    if (archive && entry.checkpoint.kind === "jsonl") {
      // A replacement can change the inode while a sibling still shares the same rollup key.
      entry.checkpoint.archivePrefix = resolveSessionArchiveReadPathPrefix(sourcePath, ".");
    }
    const tailCosts = entry.rollup === previous?.rollup ? tail?.costs : undefined;
    const { valueJson, blob, partitions, untimestampedRows } = partitionUsageCostRollup(
      entry,
      checkProgress,
    );
    const replacePartitions =
      previous === undefined || !envelope?.projection || quarterGaps.has(file.filePath);
    const previousPartitions = new Map(
      priorPartitions.map((partition) => [partition.date, partition.valueJson]),
    );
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
      ...(archive && !unreadable.has(sourcePath) ? { sourcePath } : {}),
      value,
      blob,
      updatedAt: entry.scannedAt,
      partitions: changedPartitions,
      removedDates,
      replacePartitions,
      ...(recount ? { recount } : {}),
      usage: {
        pricingFingerprint: entry.pricingFingerprint,
        facts: encodeUsageCostRollupFacts(entry, entry.scannedAt),
        untimestamped: untimestampedRows,
        ...(tailCosts ? { tailCosts } : {}),
      },
    });
    if (tailCosts) {
      tailWrites.set(file.filePath, { file, updatedAt: entry.scannedAt });
    } else {
      pendingRollups.push({
        row: { key: file.filePath, valueJson, updatedAt: entry.scannedAt },
        body,
      });
    }
    pendingTransfers.push(
      value.buffer,
      ...changedPartitions.flatMap((partition) =>
        partition.quarters ? [partition.quarters.blob.buffer] : [],
      ),
    );
    if (!body) {
      pendingTransfers.push(
        blob.buffer,
        ...changedPartitions.map((partition) => partition.blob.buffer),
      );
    }
    if (pending.length === 50 || pendingBytes >= 1024 * 1024 || performance.now() >= flushAt) {
      await flush();
    }
    if (recount) {
      recounted.add(filePath);
    }
    changed = true;
  }
  await flush();
  if (tailWrites.size > 0) {
    const written = await readCacheOrEmpty(
      (db) =>
        readSessionUsageSourceCheckpointsInDatabase(db, [...tailWrites.keys()], {
          includeFacts: false,
        }),
      () => undefined,
    );
    for (const [key, { file, updatedAt }] of tailWrites) {
      if (written?.get(key)?.updatedAt !== updatedAt) {
        remaining.push(file);
      }
    }
  }
  const forkRecountPending =
    forkRecount &&
    [...forkRecount].filter(
      (key) =>
        !recounted.has(key) && (operation.sessionFiles !== undefined || sourcesByPath.has(key)),
    );
  if (forkRecountPending?.length === 0) {
    await host("write-quarters", { quarters: [], usage: [], forkRecountCompletedAt: Date.now() });
  }
  const remainingPaths = new Set(remaining.map((file) => file.filePath));
  const unscanned = new Set([...remainingPaths, ...deferredSources.map(([filePath]) => filePath)]);
  const canPruneArchive = (key: string) => !retainedArchiveKeys.has(key) && !unscanned.has(key);
  if (archiveIndex?.size && supersededArchiveKey) {
    const canPrune = (key: string) => {
      if (livePaths.has(key)) {
        return false;
      }
      const current = supersededArchiveKey(key);
      return current !== undefined && canPruneArchive(current);
    };
    if (archiveUpdates) {
      for (const [key, entry] of archiveUpdates) {
        if (canPrune(key)) {
          await pruner.prune({ key, valueJson: "", updatedAt: archiveUpdatedAt(entry) });
          changed = true;
        }
      }
    } else {
      await prune({ include: ({ key }) => canPrune(key) });
    }
  }
  await pruner.flush();
  await settleReadPacing();
  const missingTranscripts: string[] = [];
  const unreadableSelectors: string[] = [];
  const archiveSources = new Map<string, string>();
  const archiveSessionIds = new Map<string, string>();
  const remainingFiles: UsageCostPendingFile[] = [];
  if (operation.sessionFiles) {
    const displaced = new Map<string, string>();
    const defer = (sessionFile: string, file: (typeof files)[number], reselected = false) => {
      remainingFiles.push({
        sessionFile,
        ...(reselected ? { reselected: true } : {}),
        rollupId: file.filePath,
        ...(file.kind === "jsonl" && file.sourcePath !== sessionFile
          ? { sourcePath: file.sourcePath }
          : {}),
      });
    };
    for (const [index, sessionFile] of operation.sessionFiles.entries()) {
      const file = selectedFiles[index];
      if (!file) {
        const previous = operation.deferredArchives?.get(sessionFile);
        if (previous) {
          archiveSources.set(sessionFile, previous);
        }
        missingTranscripts.push(sessionFile);
        continue;
      }
      if (remainingPaths.has(file.filePath)) {
        defer(sessionFile, file);
        continue;
      }
      const winner = filesByPath.get(file.filePath)!;
      if (winner.kind === "jsonl") {
        if (winner.sourcePath !== sessionFile) {
          archiveSources.set(sessionFile, winner.sourcePath);
        }
        if (winner.sessionId) {
          archiveSessionIds.set(winner.sourcePath, winner.sessionId);
        }
      }
      if (unreadableRollups.has(file.filePath)) {
        unreadableSelectors.push(sessionFile);
      } else if (disappearedDuringScan.has(winner.sourcePath)) {
        if (winner.sourcePath !== sessionFile) {
          displaced.set(sessionFile, winner.sourcePath);
        }
      } else if (missingArchivePaths.size) {
        const previous = operation.deferredArchives?.get(sessionFile);
        if (previous) {
          for (const candidate of [sessionFile, previous]) {
            if (missingArchivePaths.has(candidate)) {
              missingArchivePaths.set(candidate, winner.sourcePath);
            }
          }
        }
      }
    }
    if (displaced.size) {
      const selectors = [...displaced.keys()];
      const survivors = await resolveUsageCostTranscriptFiles(selectors, {
        ...access,
        deferredArchives: displaced,
      });
      for (const [index, sessionFile] of selectors.entries()) {
        const survivor = survivors[index];
        if (survivor) {
          defer(sessionFile, survivor, true);
        } else {
          missingTranscripts.push(sessionFile);
        }
      }
    }
  } else {
    for (const file of remaining) {
      remainingFiles.push({ sessionFile: file.sourcePath, rollupId: file.filePath });
    }
    for (const [rollupId, source] of deferredSources) {
      remainingFiles.push({ sessionFile: source.sourcePath, rollupId });
    }
  }
  return {
    kind: "refresh",
    changed,
    ...(disappearedDuringScan.size ? { disappearedDuringScan: [...disappearedDuringScan] } : {}),
    ...(missingTranscripts.length ? { missingTranscripts } : {}),
    ...(archiveSources.size || missingArchivePaths.size || archiveSessionIds.size
      ? { archiveSources }
      : {}),
    ...(archiveSessionIds.size ? { archiveSessionIds } : {}),
    ...(missingArchivePaths.size ? { missingArchivePaths } : {}),
    ...(unreadableSelectors.length ? { unreadableSelectors } : {}),
    ...(unreadable.size
      ? {
          unreadableFiles: [...unreadable].map(([sessionFile, error]) => ({
            sessionFile,
            message: formatErrorMessage(error),
          })),
        }
      : {}),
    ...(forkRecountPending?.length ? { forkRecount: forkRecountPending } : {}),
    ...(remainingFiles.length ? { remainingFiles } : {}),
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
