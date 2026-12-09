import {
  parseSqliteSessionFileMarker,
  type SqliteSessionFileMarker,
} from "../config/sessions/legacy-sqlite-marker.js";
import { createUsageCalendar } from "../shared/usage-calendar.js";
import type { SessionCostUsageRollupRow } from "./session-cost-usage-cache.kernel.js";
import {
  resolveUsageCostTranscriptFiles,
  resolveUsageCostTranscriptPaths,
  type UsageCostCollectionAccess,
} from "./session-cost-usage-collection.js";
import { USAGE_CACHE_READ_BYTES, UsageMemoryLimitError } from "./session-cost-usage-expressions.js";
import { createUsageOverviewBatchBuilder } from "./session-cost-usage-overview-batch.js";
import { expandUsageOverviewFamilies } from "./session-cost-usage-overview-load.js";
import { readKeptUsageSourcesInDatabase } from "./session-cost-usage-overview-sql.worker.js";
import {
  readSessionUsageMissingCostInDatabase,
  readSessionUsageQuarterTotalsInDatabase,
  readSessionUsageSourceMissingCostInDatabase,
  readSessionUsageSourceQuartersInDatabase,
  readSessionUsageSourcesInDatabase,
  readSessionUsageSourceStatesInDatabase,
  type SessionUsageSourceSelection,
} from "./session-cost-usage-partitions.worker.js";
import {
  createUsageDayKeyFormatter,
  finishUsageCostSummary,
} from "./session-cost-usage-projection.js";
import {
  addMissing,
  addUsageQuartersToDailyTotals,
} from "./session-cost-usage-quarters-columns.js";
import { createUsageOverviewFold } from "./session-cost-usage-quarters-fold.js";
import {
  createUsageQuarterRange,
  decodeUsageCostQuarters,
  SPLIT_QUARTER,
  TOTAL_FIELDS,
  usageQuartersNeedTranscript,
  type UsageCostQuarterBlock,
  type UsageQuarterRange,
} from "./session-cost-usage-quarters.js";
import {
  readUsageCostQuarterMonthsInDatabase,
  readUsageCostQuarterSnapshotInDatabase,
  readUsageCostRollupRowsInDatabase,
  type UsageCostQuarterSnapshotEntry,
} from "./session-cost-usage-quarters.worker.js";
import {
  canUseUsageCostRollupForPartial,
  decodeUsageCostRollup,
  decodeUsageCostRollupEnvelope,
  isUsageCostRollupFresh,
} from "./session-cost-usage-rollup-codec.js";
import { addRollupToCostUsageSummary } from "./session-cost-usage-rollup.js";
import { TOTAL_COLUMNS, type UsageTotalsColumns } from "./session-cost-usage-rows.js";
import { createEmptyCostUsageTotals } from "./session-cost-usage-totals.js";
import { USAGE_REPLAY_BYTES } from "./session-cost-usage-worker-refresh.js";
import { readUsageCostReportEntry } from "./session-cost-usage-worker-report.js";
import type {
  UsageCostWorkerOperation,
  UsageCostWorkerResult,
  UsageCostWorkerSession,
} from "./session-cost-usage-worker.types.js";
import type {
  CostUsageTotals,
  UsageCacheStatus,
  UsageCostTranscriptFile,
} from "./session-cost-usage.types.js";
import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";
import { runSqliteReadSnapshotSync } from "./sqlite-transaction.js";

const USAGE_AGGREGATE_BOUNDARY_MESSAGE =
  "Some usage needs chat history details for this date range or time zone. Select a session for exact usage.";

type QuarterOperation = Extract<UsageCostWorkerOperation, { kind: "overview" | "summary" }>;

type InstanceState =
  | {
      state: "covered";
      blocks: UsageCostQuarterBlock[];
      untimestamped?: NonNullable<
        ReturnType<typeof decodeUsageCostRollup>
      >["rollup"]["untimestamped"];
      computedAt: number;
      fresh: boolean;
    }
  /** Not summarized yet: missing, stale, rebuilding, or awaiting quarter backfill. */
  | { state: "pending" }
  /** Covered data cannot answer this calendar exactly; a session detail read can. */
  | { state: "exact"; fresh?: boolean };

/** SQLite freshness without transcript statistics: last mutation and rewrite generation. */
type SqliteFreshness = {
  kind: "sqlite-mutation";
  sourcePath: string;
  mtimeMs: number;
  generation: string | null;
};
type InstanceSource = UsageCostTranscriptFile | SqliteFreshness;

/** Fold quarter rows for the Usage overview (per family) or `usage.cost` (per day). */
export async function projectUsageCostQuartersInWorker(params: {
  operation: QuarterOperation;
  access: UsageCostCollectionAccess;
  inventory: () => Promise<UsageCostWorkerSession[]>;
  readFreshness: (
    markers: readonly SqliteSessionFileMarker[],
  ) => Promise<Array<{ mtimeMs: number; generation: string | null } | undefined>>;
  /** Whether a transcript lives in the cache database, so SQL can check it with its window. */
  isCacheStore: (marker: SqliteSessionFileMarker) => boolean;
  /** Read the cache database; transient failures yield `empty()`. */
  readCache: <T>(read: (db: EngineConnection) => T, empty: () => T) => Promise<T>;
  /** Transcript replay inputs for sub-quarter `usage.cost` ranges. */
  scan: Parameters<typeof readUsageCostReportEntry>[0]["scan"];
  throwIfCancelled: () => void;
}): Promise<UsageCostWorkerResult> {
  const { operation, access } = params;
  const range = createUsageQuarterRange({
    startMs: operation.startMs,
    endMs: operation.endMs,
    calendar: createUsageCalendar(operation.dayBucket),
  });
  const invalidRows = new Map<string, SessionCostUsageRollupRow>();
  const counts = {
    /** Instances folded into the report. */
    cached: 0,
    /** Instances missing or older than their transcript; folded ones still count. */
    stale: 0,
    /** Instances omitted without a refresh: exact details or replay allowance needed. */
    deferred: 0,
    /** Deferred instances that need a session detail read for exact usage. */
    boundary: 0,
    /** Instances without quarter rows yet (refresh or upgrade backfill pending). */
    pending: 0,
    refreshedAt: 0,
  };

  function evaluateInstance(instanceParams: {
    path: string | undefined;
    file: InstanceSource | undefined;
    entry: UsageCostQuarterSnapshotEntry | undefined;
  }): InstanceState {
    const { path, file, entry } = instanceParams;
    if (path === undefined || !entry || !file) {
      return { state: "pending" };
    }
    let fresh: boolean;
    let computedAt: number;
    if (entry.checked) {
      // SQL already compared the stored facts with the session window.
      ({ fresh, scannedAt: computedAt } = entry.checked);
    } else {
      const facts = entry.facts;
      if (!facts) {
        return { state: "pending" };
      }
      // Facts stored beside report rows stand in for an envelope the reader did not read.
      if (entry.envelope && !entry.envelope.projection) {
        return { state: "pending" };
      }
      if (entry.envelope && entry.row.bodyBytes !== entry.envelope.body.storedBytes) {
        invalidRows.set(entry.row.key, entry.row);
        return { state: "pending" };
      }
      const checkpoint = facts.checkpoint;
      if (file.kind === "sqlite-mutation") {
        if (checkpoint.kind !== "sqlite" || (checkpoint.generation ?? null) !== file.generation) {
          // Discovery and the cache crossed a rewrite; the refresh owner rebuilds it.
          return { state: "pending" };
        }
        // Transcript writes advance the mutation time; a later append keeps the prefix usable.
        fresh = checkpoint.mtimeMs >= file.mtimeMs;
      } else {
        // usage.cost rejects a checkpoint beyond the current transcript, such as a shorter rewrite.
        if (!canUseUsageCostRollupForPartial({ checkpoint, file })) {
          return { state: "pending" };
        }
        fresh = isUsageCostRollupFresh({ checkpoint, file });
      }
      if (operation.kind === "overview" && !facts.includesTimedUsage) {
        fresh = false;
      }
      computedAt = facts.scannedAt;
    }
    if (entry.missingMonths > 0) {
      return { state: "pending" };
    }
    const blocks: UsageCostQuarterBlock[] = [];
    for (const month of entry.months) {
      const block = decodeUsageCostQuarters(month.date, month.valueJson, month.blob);
      if (!block) {
        if (entry.checked) {
          corruptChecked.set(entry.row.key, entry.row.updatedAt);
        } else {
          invalidRows.set(entry.row.key, entry.row);
        }
        return { state: "pending" };
      }
      if (usageQuartersNeedTranscript(block, range)) {
        return { state: "exact", fresh };
      }
      blocks.push(block);
    }
    let untimestamped: Extract<InstanceState, { state: "covered" }>["untimestamped"];
    if (operation.kind === "overview" && operation.includeUntimestamped) {
      const decoded = decodeUsageCostRollup(
        entry.row.valueJson,
        operation.pricingFingerprint,
        entry.body ?? null,
        { remainingBytes: USAGE_CACHE_READ_BYTES },
      );
      if (decoded === null) {
        throw new UsageMemoryLimitError();
      }
      if (!decoded) {
        invalidRows.set(entry.row.key, entry.row);
        return { state: "pending" };
      }
      untimestamped = decoded.rollup.untimestamped;
    }
    return { state: "covered", blocks, untimestamped, computedAt, fresh };
  }
  /** SQL-checked rollups whose stored quarter rows failed to decode; refresh rebuilds them. */
  const corruptChecked = new Map<string, number>();

  function cacheStatusOf(): UsageCacheStatus {
    return {
      status:
        counts.stale === 0 && counts.deferred === 0
          ? "fresh"
          : counts.cached > 0 || counts.deferred > 0
            ? "partial"
            : "stale",
      cachedFiles: counts.cached,
      pendingFiles: counts.stale + counts.deferred,
      staleFiles: counts.stale,
      refreshedAt: counts.refreshedAt || undefined,
      ...(counts.boundary > 0
        ? {
            partial: {
              reason: "aggregate-boundary" as const,
              message: USAGE_AGGREGATE_BOUNDARY_MESSAGE,
            },
          }
        : {}),
    };
  }
  const observe = (snapshot: Map<string, UsageCostQuarterSnapshotEntry>) => {
    for (const entry of snapshot.values()) {
      counts.refreshedAt = Math.max(
        counts.refreshedAt,
        entry.checked?.scannedAt ?? entry.facts?.scannedAt ?? 0,
      );
    }
  };

  const families =
    operation.kind === "summary"
      ? [await params.inventory()]
      : expandUsageOverviewFamilies(operation);
  const instances = families.flat();
  const paths = await resolveUsageCostTranscriptPaths(
    instances.map((instance) => instance.sessionFile),
    access,
  );
  // SQLite transcripts stored in the cache database: SQL checks their stored facts against
  // the session window, without reading rollup envelopes or each transcript's freshness.
  const local = new Set<string>();
  if (operation.kind === "summary" || !operation.includeUntimestamped) {
    for (const [index, instance] of instances.entries()) {
      const marker = parseSqliteSessionFileMarker(instance.sessionFile);
      if (paths[index] !== undefined && marker && params.isCacheStore(marker)) {
        local.add(paths[index]);
      }
    }
  }
  // Read only compact SQL freshness facts before resolving fallback sources.
  const readChecked = (db: EngineConnection) => {
    const entries = new Map<string, UsageCostQuarterSnapshotEntry>();
    /** Window mutation time of each SQL-checked rollup, pending ones included. */
    const checked = new Map<string, number>();
    const states =
      local.size > 0 && !isPostgresSqlConnection(db)
        ? readSessionUsageSourceStatesInDatabase(db, {
            pricingFingerprint: operation.pricingFingerprint,
            requested: local.size,
          })
        : undefined;
    if (states) {
      for (const state of states) {
        if (!local.has(state.rollupKey)) {
          continue;
        }
        checked.set(state.rollupKey, state.mutationMs);
        if (state.state === "pending") {
          continue;
        }
        entries.set(state.rollupKey, {
          row: {
            key: state.rollupKey,
            valueJson: "",
            updatedAt: state.rollupUpdatedAt,
            bodyBytes: 0,
          },
          checked: { fresh: state.state === "fresh", scannedAt: state.scannedAt },
          months: [],
          missingMonths: 0,
        });
      }
    }
    return { entries, checked };
  };
  const emptyChecked = () => ({
    entries: new Map<string, UsageCostQuarterSnapshotEntry>(),
    checked: new Map<string, number>(),
  });
  const overviewRead = local.size
    ? await params.readCache(readChecked, emptyChecked)
    : emptyChecked();
  // Freshness facts for cached instances: SQLite mutation facts, or file stats for JSONL.
  const files: Array<InstanceSource | undefined> = Array(instances.length);
  const sqlite: Array<{ index: number; marker: SqliteSessionFileMarker }> = [];
  const jsonl: number[] = [];
  for (const [index, instance] of instances.entries()) {
    const path = paths[index];
    const mutationMs = path === undefined ? undefined : overviewRead?.checked.get(path);
    if (mutationMs !== undefined) {
      files[index] = {
        kind: "sqlite-mutation",
        sourcePath: instance.sessionFile,
        mtimeMs: mutationMs,
        generation: null,
      };
      continue;
    }
    if (path === undefined) {
      continue;
    }
    const marker = parseSqliteSessionFileMarker(instance.sessionFile);
    if (marker) {
      sqlite.push({ index, marker });
    } else {
      jsonl.push(index);
    }
  }
  const [mutations, stats] = await Promise.all([
    params.readFreshness(sqlite.map(({ marker }) => marker)),
    resolveUsageCostTranscriptFiles(
      jsonl.map((index) => instances[index]!.sessionFile),
      access,
    ),
  ]);
  for (const [position, { index }] of sqlite.entries()) {
    const facts = mutations[position];
    files[index] = facts && {
      kind: "sqlite-mutation",
      sourcePath: instances[index]!.sessionFile,
      ...facts,
    };
  }
  for (const [position, index] of jsonl.entries()) {
    files[index] = stats[position];
  }

  if (operation.kind === "summary") {
    // Sub-quarter ranges replay transcripts within one bounded allowance.
    const replayBudget = {
      remainingBytes: USAGE_REPLAY_BYTES,
      deadline: performance.now() + 5_000,
    };
    const replay = (entry: UsageCostQuarterSnapshotEntry, file: InstanceSource) => {
      const checkpoint = entry.envelope!.checkpoint;
      let transcript: UsageCostTranscriptFile;
      if (file.kind === "sqlite-mutation") {
        if (checkpoint.kind !== "sqlite") {
          return undefined;
        }
        transcript = { ...file, ...checkpoint, kind: "sqlite", filePath: entry.row.key };
      } else {
        transcript = file;
      }
      return readUsageCostReportEntry({
        prepared: {
          valueJson: entry.row.valueJson,
          blob: entry.body ?? null,
          envelope: entry.envelope,
          selected: undefined,
        },
        file: transcript,
        startMs: operation.startMs,
        endMs: operation.endMs,
        dayBucket: operation.dayBucket,
        scan: params.scan,
        throwIfCancelled: params.throwIfCancelled,
        replayBudget,
        cacheBudget: { remainingBytes: Number.POSITIVE_INFINITY },
      });
    };
    const formatDay = createUsageDayKeyFormatter(operation.dayBucket);
    const daily = new Map<string, CostUsageTotals>();
    const totals = createEmptyCostUsageTotals();
    const staleSessionFiles = new Set<string>();
    const addExact = async (
      source: UsageCostWorkerSession,
      entry: UsageCostQuarterSnapshotEntry | undefined,
      file: InstanceSource | undefined,
      fresh: boolean | undefined,
    ) => {
      const replayed = entry && file ? await replay(entry, file) : null;
      if (replayed) {
        counts.cached += 1;
        if (fresh === false) {
          counts.stale += 1;
          staleSessionFiles.add(source.sessionFile);
        }
        addRollupToCostUsageSummary({
          rollup: replayed.rollup,
          civilDays: operation.dayBucket.civilDays,
          startMs: operation.startMs,
          endMs: operation.endMs,
          formatDay,
          daily,
          totals,
        });
      } else if (replayed === null) {
        // The bounded replay allowance is spent; the summary stays partial.
        counts.deferred += 1;
      } else {
        // A failed replay omits the file and asks the refresh owner to rebuild it.
        counts.stale += 1;
        staleSessionFiles.add(source.sessionFile);
        if (entry) {
          invalidRows.set(entry.row.key, entry.row);
        }
      }
    };
    // One snapshot evaluates every instance and sums the report rows of the covered ones.
    const read = await params.readCache(
      (db) =>
        runSqliteReadSnapshotSync(db, () => {
          const reportSources = isPostgresSqlConnection(db)
            ? undefined
            : readSessionUsageSourcesInDatabase(db);
          // Deleted sessions of this database keep their usage rows; an archived transcript of
          // one never counts a second time.
          const kept = reportSources
            ? readKeptUsageSourcesInDatabase(db, operation, params.isCacheStore)
            : [];
          const keptSessions = new Set(kept.map((source) => source.session_id));
          const checked = overviewRead.checked;
          const entries = readUsageCostQuarterSnapshotInDatabase(db, {
            filePaths: [
              ...new Set(
                paths.filter((path): path is string => path !== undefined && !checked.has(path)),
              ),
            ],
            startMs: operation.startMs,
            endMs: operation.endMs,
            pricingFingerprint: operation.pricingFingerprint,
            includeBodies: true,
            reportSources,
            throwIfCancelled: params.throwIfCancelled,
          });
          // A checked source sums its report rows while they belong to the update SQL checked;
          // one written since stays pending and its refresh is requested.
          for (const [key, entry] of overviewRead.entries) {
            const source = reportSources?.get(key);
            if (source?.updatedAt === entry.row.updatedAt) {
              entries.set(key, { ...entry, currentRows: true, sourceId: source.sourceId });
            }
          }
          const states = instances.map((instance, index): InstanceState | { state: "kept" } =>
            instance.sessionId !== undefined && keptSessions.has(instance.sessionId)
              ? { state: "kept" }
              : evaluateInstance({
                  path: paths[index],
                  file: files[index],
                  entry: paths[index] === undefined ? undefined : entries.get(paths[index]),
                }),
          );
          const included = new Map<number, { key: string; updatedAt: number }>();
          for (const [index, state] of states.entries()) {
            const entry = paths[index] === undefined ? undefined : entries.get(paths[index]);
            if (state.state === "covered" && entry?.sourceId !== undefined) {
              included.set(entry.sourceId, { key: entry.row.key, updatedAt: entry.row.updatedAt });
            }
          }
          for (const source of kept) {
            included.set(source.source_id, {
              key: source.rollup_key,
              updatedAt: source.rollup_updated_at,
            });
          }
          const totalsOf = () =>
            included.size > 0
              ? readUsageRowTotalsInDatabase(db, {
                  included,
                  sourceIds: [...(reportSources?.values() ?? [])].map(({ sourceId }) => sourceId),
                  range,
                })
              : undefined;
          let rowTotals = totalsOf();
          // Kept rows the calendar splits have no transcript to replay; the session's retained
          // archive answers instead, and without one the report stays partial.
          const split = new Set(
            kept.filter((s) => rowTotals?.exact.has(s.rollup_key)).map((s) => s.session_id),
          );
          if (split.size > 0) {
            for (const source of kept.filter((s) => split.has(s.session_id))) {
              included.delete(source.source_id);
            }
            for (const [index, instance] of instances.entries()) {
              if (instance.sessionId !== undefined && split.delete(instance.sessionId)) {
                const entry = paths[index] === undefined ? undefined : entries.get(paths[index]);
                states[index] = evaluateInstance({ path: paths[index], file: files[index], entry });
                if (states[index].state === "covered" && entry?.sourceId !== undefined) {
                  included.set(entry.sourceId, entry.row);
                }
              }
            }
            rowTotals = totalsOf();
          }
          return { entries, states, rowTotals, unreplayed: split.size };
        }),
      () => undefined,
    );
    if (read) {
      observe(read.entries);
      counts.deferred += read.unreplayed;
      counts.boundary += read.unreplayed;
    }
    // Keep file order and per-quarter additions so repeated reports add identically.
    for (const [index, source] of instances.entries()) {
      params.throwIfCancelled();
      const file = files[index];
      const entry = paths[index] === undefined ? undefined : read?.entries.get(paths[index]);
      const instance = read?.states[index] ?? { state: "pending" as const };
      if (instance.state === "kept") {
        continue;
      }
      if (instance.state === "pending") {
        counts.stale += 1;
        staleSessionFiles.add(source.sessionFile);
        continue;
      }
      if (instance.state === "exact") {
        await addExact(source, entry, file, instance.fresh);
        continue;
      }
      const replayRow = entry && read?.rowTotals?.exact.get(entry.row.key);
      if (replayRow !== undefined) {
        const envelope =
          replayRow &&
          decodeUsageCostRollupEnvelope(replayRow.valueJson, operation.pricingFingerprint);
        if (envelope) {
          Object.assign(entry!, { envelope, body: replayRow!.blob });
          entry!.row.valueJson = replayRow!.valueJson;
          await addExact(source, entry, file, instance.fresh);
        } else {
          counts.stale += 1;
          staleSessionFiles.add(source.sessionFile);
        }
        continue;
      }
      counts.cached += 1;
      if (!instance.fresh) {
        counts.stale += 1;
        staleSessionFiles.add(source.sessionFile);
      }
      for (const block of instance.blocks) {
        addUsageQuartersToDailyTotals({ block, range, daily, totals });
      }
    }
    const dayTotals = (slot: number) => {
      const date = range.dates[slot >> 8]!;
      let target = daily.get(date);
      if (!target) {
        target = createEmptyCostUsageTotals();
        daily.set(date, target);
      }
      return target;
    };
    for (const { slot, values } of read?.rowTotals?.quarters ?? []) {
      for (const target of [dayTotals(slot), totals]) {
        for (const [index, column] of TOTAL_COLUMNS.entries()) {
          target[TOTAL_FIELDS[index]!] += values[column];
        }
      }
    }
    for (const { slot, provider, model, missing } of read?.rowTotals?.missing ?? []) {
      const entries = [[`${provider || "unknown"}/${model || "unknown"}`, missing] as const];
      for (const target of [dayTotals(slot), totals]) {
        addMissing((target.missingCostByModel ??= {}), entries);
      }
    }
    return {
      kind: "summary",
      summary: finishUsageCostSummary({
        daily,
        totals,
        startMs: operation.startMs,
        endMs: operation.endMs,
        formatDay,
        cacheStatus: cacheStatusOf(),
      }),
      staleSessionFiles: [...staleSessionFiles],
      invalidRows: [...invalidRows.values()],
    };
  }

  const batch = createUsageOverviewBatchBuilder();
  const computing: boolean[] = [];
  const staleSessionFiles = new Set<string>();
  const fold = createUsageOverviewFold(range);
  // Fold a bounded window of cache rows at a time, under one report snapshot.
  // A family can span windows, but its aggregate keeps the same input order.
  const foldFromSnapshot = (db: EngineConnection) => {
    const current = local.size ? readChecked(db) : overviewRead;
    const loadWindow = (start: number, end: number) => {
      const budget = { remainingBytes: USAGE_CACHE_READ_BYTES };
      const localKeys = new Set<string>();
      const fallback = new Set<string>();
      for (const key of paths.slice(start, end)) {
        if (key !== undefined) {
          if (current.entries.has(key)) {
            localKeys.add(key);
          } else if (!current.checked.has(key)) {
            fallback.add(key);
          }
        }
      }
      const entries = readUsageCostQuarterSnapshotInDatabase(db, {
        filePaths: [...fallback],
        startMs: operation.startMs,
        endMs: operation.endMs,
        pricingFingerprint: operation.pricingFingerprint,
        includeBodies: operation.includeUntimestamped === true,
        throwIfCancelled: params.throwIfCancelled,
        windowBudget: budget,
      });
      const months = readUsageCostQuarterMonthsInDatabase(db, {
        startMs: operation.startMs,
        endMs: operation.endMs,
        rollupKeys: [...localKeys],
        budget,
      });
      for (const key of localKeys) {
        entries.set(key, { ...current.entries.get(key)!, ...months.get(key) });
      }
      return entries;
    };
    let index = 0;
    let loaded = new Map<string, UsageCostQuarterSnapshotEntry>();
    let through = 0;
    for (const family of families) {
      params.throwIfCancelled();
      let covered = 0;
      let incomplete = false;
      for (const instance of family) {
        if (index === through) {
          loaded.clear();
          through = Math.min(index + 64, instances.length);
          for (;;) {
            try {
              loaded = loadWindow(index, through);
              break;
            } catch (error) {
              if (!(error instanceof UsageMemoryLimitError) || through === index + 1) {
                throw error;
              }
              through = index + Math.floor((through - index) / 2);
            }
          }
          observe(loaded);
        }
        const key = paths[index];
        const mutation = key === undefined ? undefined : current.checked.get(key);
        const file =
          mutation === undefined
            ? files[index]
            : {
                kind: "sqlite-mutation" as const,
                sourcePath: instance.sessionFile,
                mtimeMs: mutation,
                generation: null,
              };
        const state = evaluateInstance({
          path: key,
          file,
          entry: key === undefined ? undefined : loaded.get(key),
        });
        index++;
        if (state.state !== "covered") {
          incomplete = true;
          if (state.state === "exact") {
            counts.deferred += 1;
            counts.boundary += 1;
          } else {
            counts.pending += 1;
            staleSessionFiles.add(file?.sourcePath ?? instance.sessionFile);
          }
          continue;
        }
        covered += 1;
        counts.cached += 1;
        if (!state.fresh) {
          staleSessionFiles.add(file?.sourcePath ?? instance.sessionFile);
        }
        fold.addInstance({
          computedAt: state.computedAt,
          ...(state.fresh ? {} : { staleSince: file!.mtimeMs }),
        });
        for (const block of state.blocks) {
          fold.addBlock(block);
        }
        if (state.untimestamped) {
          fold.addUntimestamped(state.untimestamped);
        }
      }
      if (covered > 0) {
        fold.finishInto(batch);
      } else {
        batch.addEmpty();
      }
      computing.push(incomplete);
    }
    return true;
  };
  if (
    !(await params.readCache(
      (db) => runSqliteReadSnapshotSync(db, () => foldFromSnapshot(db)),
      () => false,
    ))
  ) {
    const empty = createUsageOverviewBatchBuilder();
    families.forEach(() => empty.addEmpty());
    return {
      kind: "overview",
      batch: empty.finish(),
      computing: families.map(() => true),
      summarizing: instances.length,
      cacheStatus: {
        status: "stale",
        cachedFiles: 0,
        pendingFiles: instances.length,
        staleFiles: instances.length,
      },
      staleSessionFiles: instances.map(({ sessionFile }) => sessionFile),
      invalidRows: [],
    };
  }
  counts.stale = staleSessionFiles.size;
  if (corruptChecked.size > 0) {
    // The refresh rebuilds a rollup only while its row still matches what the reader saw.
    const stored = await params.readCache(
      (db) =>
        readUsageCostRollupRowsInDatabase(
          db,
          [...corruptChecked].map(([key, updatedAt]) => ({ key, updatedAt })),
        ),
      () => new Map<string, { valueJson: string; blob: Uint8Array | null }>(),
    );
    for (const [key, row] of stored) {
      invalidRows.set(key, {
        key,
        valueJson: row.valueJson,
        updatedAt: corruptChecked.get(key)!,
        bodyBytes: row.blob?.byteLength ?? 0,
      });
    }
  }
  return {
    kind: "overview",
    batch: batch.finish(),
    computing,
    summarizing: counts.pending,
    cacheStatus: cacheStatusOf(),
    staleSessionFiles: [...staleSessionFiles],
    invalidRows: [...invalidRows.values()],
  };
}

/**
 * Report table totals of the included sources per report-calendar quarter, in the caller's
 * read snapshot. Sources with activity in a quarter the calendar splits leave the sums and
 * return in `exact` with their rollup row for a transcript replay.
 */
function readUsageRowTotalsInDatabase(
  db: EngineConnection,
  params: {
    /** Rollup key and update of each included source, by source id. */
    included: ReadonlyMap<number, { key: string; updatedAt: number }>;
    /** Every stored source id; the sums name whichever side of the split is smaller. */
    sourceIds: readonly number[];
    range: UsageQuarterRange;
  },
) {
  const { range } = params;
  const included = new Map(params.included);
  const selection = (): SessionUsageSourceSelection => {
    const excluded = params.sourceIds.filter((id) => !included.has(id));
    return excluded.length < included.size
      ? { exclude: excluded }
      : { include: [...included.keys()] };
  };
  const bounds = { startMs: range.startMs, endMs: range.endMs };
  let grouped = readSessionUsageQuarterTotalsInDatabase(db, { sources: selection(), ...bounds });
  const unresolved = new Set(
    grouped
      .filter((row) => {
        const slot = range.slotAt(row.quarter_time);
        return slot === undefined || slot === SPLIT_QUARTER;
      })
      .map((row) => row.quarter_time),
  );
  const exact = new Map<string, { valueJson: string; blob: Uint8Array | null } | null>();
  const quarters: Array<{ slot: number; values: UsageTotalsColumns }> = [];
  // Usage without provider and model has no model row; its missing count stays in the quarter.
  const unattributed = new Map<string, { slot: number; count: number }>();
  const attribute = (key: string, slot: number, count: number) => {
    unattributed.set(key, { slot, count: (unattributed.get(key)?.count ?? 0) + count });
  };
  // A clock change can put one quarter on different local days per source.
  const sourceSlots = new Map<string, number>();
  const sourceQuarter = (sourceId: number, quarterTime: number) => `${quarterTime}:${sourceId}`;
  if (unresolved.size > 0) {
    const rows = readSessionUsageSourceQuartersInDatabase(db, [...unresolved])
      .filter((row) => included.has(row.source_id))
      .map((row) => ({
        row,
        slot: range.slotAt(row.quarter_time, [row.first_offset_ms, row.last_offset_ms])!,
      }));
    const exactSources = new Set(
      rows.filter(({ slot }) => slot === SPLIT_QUARTER).map(({ row }) => row.source_id),
    );
    for (const { row, slot } of rows) {
      if (slot >= 0 && !exactSources.has(row.source_id)) {
        const key = sourceQuarter(row.source_id, row.quarter_time);
        sourceSlots.set(key, slot);
        quarters.push({ slot, values: row });
        attribute(key, slot, row.missing_cost_entries);
      }
    }
    if (exactSources.size > 0) {
      const replayed = [...exactSources].map((id) => included.get(id)!);
      for (const id of exactSources) {
        included.delete(id);
      }
      grouped = readSessionUsageQuarterTotalsInDatabase(db, { sources: selection(), ...bounds });
      const rollups = readUsageCostRollupRowsInDatabase(db, replayed);
      for (const { key } of replayed) {
        exact.set(key, rollups.get(key) ?? null);
      }
    }
  }
  for (const row of grouped) {
    const slot = unresolved.has(row.quarter_time) ? -1 : range.slotAt(row.quarter_time)!;
    if (slot >= 0) {
      quarters.push({ slot, values: row });
      attribute(String(row.quarter_time), slot, row.missing_cost_entries);
    }
  }
  const missing: Array<{ slot: number; provider: string; model: string; missing: number }> = [];
  const addMissingRow = (
    key: string,
    slot: number | undefined,
    row: { provider: string; model: string; missing: number },
  ) => {
    if (slot !== undefined && slot >= 0) {
      missing.push({ slot, provider: row.provider, model: row.model, missing: row.missing });
      attribute(key, slot, -row.missing);
    }
  };
  for (const row of readSessionUsageMissingCostInDatabase(db, {
    sources: selection(),
    ...bounds,
  })) {
    if (!unresolved.has(row.quarter_time)) {
      addMissingRow(String(row.quarter_time), range.slotAt(row.quarter_time), row);
    }
  }
  if (sourceSlots.size > 0) {
    for (const row of readSessionUsageSourceMissingCostInDatabase(db, [...unresolved])) {
      const key = sourceQuarter(row.source_id, row.quarter_time);
      addMissingRow(key, sourceSlots.get(key), row);
    }
  }
  for (const { slot, count } of unattributed.values()) {
    if (count > 0) {
      missing.push({ slot, provider: "", model: "", missing: count });
    }
  }
  return { exact, quarters, missing };
}
