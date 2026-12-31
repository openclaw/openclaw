import {
  formatSqliteSessionFileMarker,
  parseSqliteSessionFileMarker,
} from "../config/sessions/legacy-sqlite-marker.js";
import type { SessionActorStorageBinding } from "../config/sessions/session-actor-storage-binding.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { getAsyncWorkSignal, trackAsyncWork } from "../shared/async-work-scope.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { monotonicDeadlineAfter, monotonicNow } from "../shared/monotonic-time.js";
import { createPermitPool } from "../shared/permit-pool.js";
import { readAgentDeletionJournalStatusInWorker } from "../state/agent-deletion-journal.read.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { isAbortError } from "./abort-signal.js";
import { observeAgentRunActivity } from "./agent-run-activity.js";
import { formatErrorMessage } from "./errors.js";
import { LruCache } from "./lru-cache.js";
import {
  MissingUsageTranscriptsError,
  refreshCostUsageCacheForAgent,
  USAGE_COST_REFRESH_BATCH_SIZE,
} from "./session-cost-usage-aggregation.js";
import type { SessionCostUsageRollupRow } from "./session-cost-usage-cache.kernel.js";
import { isSessionCostUsageRefreshRunning } from "./session-cost-usage-cache.sqlite.js";
import { isUsageCostMemoryFailure } from "./session-cost-usage-expressions.js";
import { isSessionActorUsageRefreshRunning } from "./session-cost-usage-memory.js";
import {
  compactUsageOverviewFamilies,
  foldUsageOverviewFamilies,
  type UsageOverviewLoad,
} from "./session-cost-usage-overview-load.js";
import type {
  UsageOverviewSqlPageOrder,
  UsageOverviewSqlViewer,
} from "./session-cost-usage-overview-sql.worker.js";
import { resolveUsageCostPricingFingerprint } from "./session-cost-usage-pricing-context.js";
import {
  prepareUsageCostWorker,
  resolveUsageCostWorkerDayBucket,
  runUsageCostWorker,
  type PreparedUsageCostWorker,
} from "./session-cost-usage-worker-runtime.js";
import type {
  UsageCostWorkerResult,
  UsageCostWorkerSession,
} from "./session-cost-usage-worker.types.js";
import type {
  CostUsageSummary,
  SessionCostSummary,
  UsageCacheStatus,
  UsageDailyBucket,
} from "./session-cost-usage.types.js";
import { resolveSqliteBrokerWorkerCount } from "./worker-pool-sizing.js";

const backgroundRefreshes = createPermitPool(resolveSqliteBrokerWorkerCount());
const USAGE_COST_REFRESH_RETRY_MIN_MS = 50;
const USAGE_COST_PUBLICATION_QUIET_MS = 30_000;
const USAGE_COST_PUBLICATION_MAX_WAIT_MS = 5 * 60_000;
const USAGE_COST_REFRESH_RETRY_MAX_MS = 5_000;
const USAGE_COST_MEMORY_RETRY_MS = 5 * 60_000;
const USAGE_REPORT_REFRESH_WAIT_MS = 10_000;
const logger = createSubsystemLogger("usage-cost-cache");

type UsageCostPublicationReader = {
  resolve: (source: UsageCostRefreshState, published?: string, sessionId?: string) => void;
  linkArchives: (entries: Iterable<readonly [string, string]>) => void;
  reject: Deferred["reject"];
};

class UsageCostPublication {
  readonly readers = new Set<UsageCostPublicationReader>();
  #aliases?: Set<string>;

  constructor(
    readonly state: UsageCostRefreshState,
    readonly file: string,
  ) {}

  watchAliases(files: readonly string[]) {
    const index = this.state.readingAliases;
    for (const file of files) {
      if (file === this.file) {
        continue;
      }
      (this.#aliases ??= new Set()).add(file);
      const active = index.get(file) ?? new Set<UsageCostPublication>();
      active.add(this);
      index.set(file, active);
    }
  }

  detach(reader: UsageCostPublicationReader) {
    this.readers.delete(reader);
    if (this.readers.size > 0) {
      return;
    }
    const { readingSessionFiles, readingAliases } = this.state;
    if (readingSessionFiles.get(this.file) === this) {
      readingSessionFiles.delete(this.file);
    }
    for (const alias of this.#aliases ?? []) {
      const active = readingAliases.get(alias);
      if (active?.delete(this) && !active.size) {
        readingAliases.delete(alias);
      }
    }
  }

  resolve(published?: string, sessionId?: string): void {
    for (const reader of this.readers) {
      if (published !== undefined && published !== this.file) {
        reader.linkArchives([[this.file, published]]);
      }
      reader.resolve(this.state, published, sessionId);
    }
  }

  reject(reason: unknown): void {
    for (const reader of this.readers) {
      reader.reject(reason);
    }
  }
}

type UsageCostRefreshWindow = { firstAt: number; lastAt: number };
type UsageCostRefreshBatch = Map<string, UsageCostRefreshWindow | null | undefined>;

type UsageCostPublicationSources = {
  unreadable?: Set<string>;
  archives?: ReadonlyMap<string, string>;
  missingPaths?: ReadonlyMap<string, string | undefined>;
  archiveSessionIds?: ReadonlyMap<string, string>;
};

type UsageCostRefreshState = {
  agentId: string;
  config?: OpenClawConfig | (() => OpenClawConfig);
  databasePath: string;
  statePath: string;
  queueKey: string;
  env?: NodeJS.ProcessEnv;
  sessionActor?: SessionActorStorageBinding;
  fullRefreshRequested: boolean | "recovery";
  publishRequested?: boolean;
  completion?: ReturnType<typeof runQueuedUsageCostRefresh>;
  lossReaders: Set<
    (files: string[], source: UsageCostRefreshState, sources: UsageCostPublicationSources) => void
  >;
  pendingSessionFiles: Map<string, UsageCostRefreshWindow | null>;
  deferredArchives: Map<string, string>;
  pendingRebuildRows: Map<string, SessionCostUsageRollupRow>;
  pendingForkRecount?: string[];
  storePath: string;
  dirtySessionFiles: Set<string>;
  requestedSessionFiles: Set<string>;
  staleDuringRefresh: Map<string, string[]>;
  readingSessionFiles: Map<string, UsageCostPublication>;
  readingAliases: Map<string, Set<UsageCostPublication>>;
  runningSessionFiles: UsageCostRefreshBatch | "all";
  agentBusy: boolean;
  idleAt: number;
  resume?: () => void;
};

type UsageCostRefreshRequest = Pick<UsageCostRefreshState, "agentId" | "config" | "storePath"> & {
  databasePath?: string;
  env?: NodeJS.ProcessEnv;
  sessionActor?: SessionActorStorageBinding;
  sessionFiles?: string[];
  rebuildRows?: SessionCostUsageRollupRow[];
  staleFiles?: number;
  coalesce?: boolean;
  publish?: boolean;
};

const usageCostRefreshes = new Map<AbortSignal | undefined, Map<string, UsageCostRefreshState>>();
const usageCostMemoryFailures = new LruCache<number>(256);
const usageCostUnreadableSources = new Map<string, Map<string, number>>();

function memoryFailureKey(
  databasePath: string,
  { agentId, storePath }: Pick<UsageCostRefreshRequest, "agentId" | "storePath">,
  file?: string,
): string {
  return JSON.stringify([databasePath, normalizeAgentId(agentId), storePath, file]);
}

function resolveUsageCostRefreshDatabasePath(
  params: Pick<UsageCostRefreshRequest, "agentId" | "databasePath" | "env" | "sessionActor">,
): string {
  return (
    params.sessionActor?.path ??
    resolveOpenClawAgentSqlitePath({
      agentId: normalizeAgentId(params.agentId),
      path: params.databasePath,
      env: params.env,
    })
  );
}

function rememberUnreadableUsageSources(
  params: Pick<
    UsageCostRefreshRequest,
    "agentId" | "storePath" | "databasePath" | "env" | "sessionActor"
  >,
  files: string[],
): void {
  const scopeKey = memoryFailureKey(resolveUsageCostRefreshDatabasePath(params), params);
  const sources = usageCostUnreadableSources.get(scopeKey) ?? new Map<string, number>();
  const retryAt = monotonicNow() + USAGE_COST_MEMORY_RETRY_MS;
  for (const file of files) {
    sources.set(file, retryAt);
  }
  usageCostUnreadableSources.set(scopeKey, sources);
}

function readUnreadableUsageSources(scopeKey: string, now: number): ReadonlySet<string> {
  const sources = usageCostUnreadableSources.get(scopeKey);
  if (!sources) {
    return new Set();
  }
  for (const [file, retryAt] of sources) {
    if (retryAt <= now) {
      sources.delete(file);
    }
  }
  if (sources.size === 0) {
    usageCostUnreadableSources.delete(scopeKey);
  }
  return new Set(sources.keys());
}

function isUsageCostRefreshQueued(databasePath: string): boolean {
  return usageCostRefreshes.get(getAsyncWorkSignal())?.has(databasePath) === true;
}

function usageCostRefreshQueueSize(databasePath: string, files: Set<string>): number {
  const state = usageCostRefreshes.get(getAsyncWorkSignal())?.get(databasePath);
  if (!state) {
    return files.size;
  }
  for (const [file, pending] of state.pendingSessionFiles) {
    if (pending === null || !state.dirtySessionFiles.has(file)) {
      files.add(file);
    }
  }
  if (state.runningSessionFiles === "all") {
    return Math.max(files.size, 1);
  }
  for (const file of state.runningSessionFiles.keys()) {
    if (!state.dirtySessionFiles.has(file)) {
      files.add(file);
    }
  }
  return files.size + (state.fullRefreshRequested && files.size === 0 ? 1 : 0);
}

function collectMissingTranscripts() {
  const missing = new Map<string, "missing" | "unreadable">();
  const archives = new Map<string, string[]>();
  const absent = new Set<string>();
  const record = (files: string[]) => {
    for (const file of files) {
      missing.set(file, missing.get(file) ?? "missing");
    }
  };
  const handleMissing = (error: unknown) => {
    if (!(error instanceof MissingUsageTranscriptsError)) {
      throw error;
    }
    record(error.sessionFiles);
  };
  function filterMissing(
    result: Extract<UsageCostWorkerResult, { kind: "summary" | "sessions" }>,
    paths: readonly string[] | undefined,
    discover = false,
  ) {
    absent.clear();
    if (result.kind === "sessions" && paths) {
      if (missing.size && archives.size) {
        for (const [index, summary] of result.summaries.entries()) {
          const file = paths[index];
          if (
            file &&
            archives.has(file) &&
            missing.get(file) === "missing" &&
            summary &&
            summary.staleSince === undefined
          ) {
            missing.delete(file);
          }
        }
      }
      for (const index of result.missingSessionIndexes ?? []) {
        const file = paths[index];
        if (file) {
          absent.add(file);
        }
        if (file && archives.has(file)) {
          missing.set(file, missing.get(file) ?? "missing");
        }
      }
    }
    if (missing.size) {
      result.staleSessionFiles = result.staleSessionFiles.filter(
        (file) => !missing.has(file) || (discover && missing.get(file) === "missing"),
      );
    }
  }
  return {
    missing,
    archives,
    absent,
    recheckArchives: new Set<string>(),
    handleMissing,
    record,
    filterMissing,
    pendingReplacement: false,
  };
}

function usagePublicationFiles(
  stores: PreparedUsageCostWorker["stores"],
  databasePath: string,
  archives = new Map<string, string[]>(),
) {
  const groups = new Map<string, string[]>();
  for (const { agentId, storePath, database } of stores) {
    const key = JSON.stringify([agentId, database.path]);
    const paths = groups.get(key) ?? [];
    paths.push(storePath);
    groups.set(key, paths);
    groups.set(JSON.stringify([agentId, storePath]), paths);
  }
  const storeAliases = (file: string) => {
    const marker = parseSqliteSessionFileMarker(file);
    const paths = marker && groups.get(JSON.stringify([marker.agentId, marker.storePath]));
    if (!marker || !paths || paths.length === 1) {
      return [file];
    }
    return paths.map((storePath) =>
      storePath === marker.storePath
        ? file
        : formatSqliteSessionFileMarker({ ...marker, storePath }),
    );
  };
  const aliases = (file: string) => archives.get(file) ?? storeAliases(file);
  function linkArchives(entries?: Iterable<readonly [string, string]>) {
    for (const [selector, winner] of entries ?? []) {
      const group = [...new Set([...aliases(selector), ...aliases(winner)])];
      for (const file of group) {
        archives.set(file, group);
      }
    }
  }
  for (const [owner, refreshes] of usageCostRefreshes) {
    if (!owner?.aborted) {
      linkArchives(refreshes.get(databasePath)?.deferredArchives);
    }
  }
  return { aliases, archives, linkArchives };
}

function hasUsagePublication(state: UsageCostRefreshState, file: string) {
  return (
    state.pendingSessionFiles.has(file) ||
    (state.runningSessionFiles !== "all" && state.runningSessionFiles.has(file))
  );
}

async function flushPendingUsageCostRefresh(
  prepared: PreparedUsageCostWorker,
  losses: ReturnType<typeof collectMissingTranscripts>,
  {
    sessionFiles,
    repairFiles,
    maxPublicationWaitMs = Infinity,
    dirtyOnly = false,
  }: {
    sessionFiles?: string[];
    repairFiles?: string[];
    maxPublicationWaitMs?: number;
    dirtyOnly?: boolean;
  } = {},
): Promise<void> {
  const signal = prepared.reportSignal ?? getAsyncWorkSignal();
  signal?.throwIfAborted();
  if (maxPublicationWaitMs <= 0 || usageCostRefreshes.size === 0) {
    return;
  }
  const key = prepared.location.databasePath;
  const { aliases, archives, linkArchives } = usagePublicationFiles(
    prepared.stores,
    key,
    losses.archives,
  );
  const requestedPaths = sessionFiles && new Set(sessionFiles);
  const selectors = repairFiles ? new Set(repairFiles) : requestedPaths;
  const pending = new Map<UsageCostPublication, AbortSignal | undefined>();
  const lost = losses.missing;
  const archiveCoverage = new Map<string, { file: string; sessionId?: string } | undefined>();
  const clearLoss = (file: string, publication: "pending" | "published", sessionId?: string) => {
    if (publication === "published") {
      archiveCoverage.delete(file);
    }
    for (const name of aliases(file)) {
      const tracked = archiveCoverage.has(name);
      if (name !== file && (tracked || (publication === "published" && archives.has(file)))) {
        if (publication === "published") {
          // A clean handoff follows the final inventory. Only a covered miss needs
          // proof that the winner still exists after other publications finish.
          if (!requestedPaths && (lost.has(name) || (tracked && !archiveCoverage.get(name)))) {
            losses.recheckArchives.add(sessionId ?? file);
          }
          archiveCoverage.set(name, { file, sessionId });
        }
        if (tracked && requestedPaths?.has(name) && lost.get(name) === "missing") {
          continue;
        }
      }
      if (publication === "published" || lost.get(name) === "missing") {
        lost.delete(name);
        losses.pendingReplacement ||= publication === "pending";
      }
    }
  };
  const published = createDeferredCore();
  let remaining = 0;
  const reader: UsageCostPublicationReader = {
    linkArchives,
    resolve(source, file, sessionId) {
      if (file !== undefined) {
        // A later publisher can lose the selector alone. The exact reader can
        // still refresh the archive that this publisher successfully read.
        if (lost.size || archiveCoverage.size || archives.has(file)) {
          clearLoss(file, "published", sessionId);
        }
        if (archives.has(file)) {
          join(new Set([file]), source);
        }
      }
      if (--remaining === 0) {
        published.resolve();
      }
    },
    reject: published.reject,
  };
  function recordLoss(
    files: string[],
    source: UsageCostRefreshState,
    {
      unreadable,
      archives: selected,
      missingPaths,
      archiveSessionIds,
    }: UsageCostPublicationSources,
  ) {
    linkArchives(selected);
    for (const [absent, survivor] of missingPaths ?? []) {
      archiveCoverage.set(absent, undefined);
      if (requestedPaths?.has(absent)) {
        lost.set(absent, lost.get(absent) ?? "missing");
      }
      if (survivor !== undefined) {
        linkArchives([[absent, survivor]]);
        clearLoss(survivor, "published", archiveSessionIds?.get(survivor));
      }
    }
    for (const file of files) {
      const survivor = archiveCoverage.get(file);
      if (survivor && !unreadable?.has(file) && !archiveCoverage.has(survivor.file)) {
        if (!requestedPaths) {
          losses.recheckArchives.add(survivor.sessionId ?? survivor.file);
        }
        continue;
      }
      if (requestedPaths?.has(file) && archives.has(file) && !unreadable?.has(file)) {
        archiveCoverage.set(file, undefined);
      }
      for (const name of aliases(file)) {
        if (archiveCoverage.has(name)) {
          archiveCoverage.set(name, undefined);
        }
        if ((!selectors || selectors.has(name)) && lost.get(name) !== "unreadable") {
          lost.set(name, unreadable?.has(file) ? "unreadable" : "missing");
        }
      }
    }
    if (lost.size) {
      join(lost, source);
    }
  }
  function join(requests: Set<string> | typeof lost | undefined, source?: UsageCostRefreshState) {
    for (const [owner, refreshes] of usageCostRefreshes) {
      const state = refreshes.get(key);
      if (!state || owner?.aborted) {
        continue;
      }
      for (const requested of requests?.keys() ?? state.dirtySessionFiles) {
        const equivalents = aliases(requested);
        // Before the first cache read, only a dirty write can invalidate a
        // fresh report. Repairs and replacement reads can join explicit work.
        if (
          dirtyOnly &&
          !source &&
          !equivalents.some((file) => state.dirtySessionFiles.has(file))
        ) {
          continue;
        }
        const files = (requests ? equivalents : [requested]).filter((file) =>
          state === source ? state.pendingSessionFiles.has(file) : hasUsagePublication(state, file),
        );
        if (
          !source &&
          !files.length &&
          (state.fullRefreshRequested || state.runningSessionFiles === "all")
        ) {
          files.push(requested);
        }
        for (const file of files) {
          let completion = state.readingSessionFiles.get(file);
          if (!completion) {
            completion = new UsageCostPublication(state, file);
            state.readingSessionFiles.set(file, completion);
          }
          if (!archives.has(file)) {
            completion.watchAliases(equivalents);
          }
          if (!pending.has(completion)) {
            pending.set(completion, owner);
            completion.readers.add(reader);
            state.lossReaders.add(recordLoss);
            remaining++;
          }
        }
      }
      state.resume?.();
    }
  }
  join(selectors);
  if (pending.size > 0) {
    try {
      await waitForUsageCostPublication(published.promise, maxPublicationWaitMs, signal);
    } finally {
      for (const [completion, owner] of pending) {
        const { state, file } = completion;
        if (
          lost.size &&
          !owner?.aborted &&
          state.readingSessionFiles.get(file) === completion &&
          hasUsagePublication(state, file)
        ) {
          clearLoss(file, "pending");
        }
        completion.detach(reader);
        state.lossReaders.delete(recordLoss);
      }
    }
  }
}

async function waitForUsageCostPublication<T>(
  publication: Promise<T>,
  maxWaitMs: number,
  signal: AbortSignal | undefined,
) {
  signal?.throwIfAborted();
  const waiting = new AbortController();
  const stopWaiting = () => waiting.abort();
  signal?.addEventListener("abort", stopWaiting, { once: true });
  try {
    const result = await Promise.race([
      publication,
      waitForUsageCostRefresh(waiting.signal, maxWaitMs),
    ]);
    signal?.throwIfAborted();
    return result;
  } finally {
    signal?.removeEventListener("abort", stopWaiting);
    stopWaiting();
  }
}

export function createUsageCostPublicationDeadline(): number {
  return monotonicDeadlineAfter(USAGE_REPORT_REFRESH_WAIT_MS);
}

export function defaultCostUsageWindow(endMs: number) {
  const end = new Date(endMs);
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - 29);
  return { startMs: start.getTime(), endMs };
}

export async function loadCostUsageSummary(params: {
  publicationDeadline?: number;
  reportSignal?: AbortSignal;
  startMs?: number;
  endMs?: number;
  dayBucket?: UsageDailyBucket;
  config?: OpenClawConfig;
  agentId: string;
}): Promise<CostUsageSummary> {
  const window = defaultCostUsageWindow(Date.now());
  return loadAggregateCostUsageSummary(
    { ...params, startMs: params.startMs ?? window.startMs, endMs: params.endMs ?? window.endMs },
    params.publicationDeadline === undefined,
  );
}

export async function loadCostUsageSummaryFromCache(params: {
  publicationDeadline?: number;
  reportSignal?: AbortSignal;
  startMs: number;
  endMs: number;
  dayBucket?: UsageDailyBucket;
  config?: OpenClawConfig;
  agentId: string;
  requestRefresh?: boolean;
  onInterim?: (summary: CostUsageSummary) => void;
}): Promise<CostUsageSummary> {
  return loadAggregateCostUsageSummary(params, false);
}

async function loadAggregateCostUsageSummary(
  params: Parameters<typeof loadCostUsageSummaryFromCache>[0],
  refreshFirst: boolean,
): Promise<CostUsageSummary> {
  const prepared = prepareUsageCostWorker(params);
  const { databasePath, storePath } = prepared.location;
  const pricingFingerprint = await resolveUsageCostPricingFingerprint(
    prepared.config,
    prepared.agentDir,
  );
  const losses = collectMissingTranscripts();
  const run = async () => {
    const result = await runUsageCostWorker(prepared, {
      pricingFingerprint,
      startMs: params.startMs,
      endMs: params.endMs,
      dayBucket: resolveUsageCostWorkerDayBucket(params.dayBucket),
      kind: "summary",
      ...(losses.recheckArchives.size ? { recheckArchives: [...losses.recheckArchives] } : {}),
    });
    if (result.kind !== "summary" || !result.summary.cacheStatus) {
      throw new Error("Usage worker returned an invalid aggregate summary");
    }
    return result;
  };
  let busy = false;
  let result: Awaited<ReturnType<typeof run>>;
  if (refreshFirst || params.requestRefresh === false) {
    await flushPendingUsageCostRefresh(prepared, losses);
    if (refreshFirst) {
      const target = {
        config: params.config,
        agentId: params.agentId,
        databasePath,
        storePath,
        sessionActor: prepared.sessionActor,
      };
      const refresh = await refreshCostUsageCacheForAgent({
        ...target,
        agentDir: prepared.agentDir,
        onMissingTranscripts: losses.record,
        onUnreadableTranscripts: (files) => {
          rememberUnreadableUsageSources(target, files);
          losses.record(files);
        },
        onBusyContinuation: (sessionFiles) =>
          requestCostUsageCacheRefresh({ ...target, sessionFiles }),
      }).catch(losses.handleMissing);
      busy = refresh === "busy";
    }
    result = await run();
  } else {
    result = await runUsageReportAfterRefresh(prepared, params, run, losses, ({ summary }) =>
      params.onInterim?.({
        ...summary,
        updatedAt: Date.now(),
        cacheStatus: { ...summary.cacheStatus!, status: "refreshing" },
      }),
    );
  }
  if (refreshFirst && result.invalidRows.length > 0) {
    requestCostUsageCacheRefresh({
      config: params.config,
      agentId: params.agentId,
      storePath,
      rebuildRows: result.invalidRows,
      sessionActor: prepared.sessionActor,
    });
  }
  const { summary } = result;
  const cacheStatus = summary.cacheStatus!;
  if (losses.missing.size > 0 || result.archiveCoverageLost) {
    cacheStatus.status = "partial";
  } else if (
    busy ||
    losses.pendingReplacement ||
    isUsageCostRefreshQueued(databasePath) ||
    (prepared.memory
      ? isSessionActorUsageRefreshRunning(prepared.memory)
      : await isSessionCostUsageRefreshRunning(params.agentId, databasePath))
  ) {
    cacheStatus.status = "refreshing";
  }
  summary.updatedAt = Date.now();
  return summary;
}

function requestUsageReportRepair(
  stores: PreparedUsageCostWorker["stores"],
  params: UsageCostRefreshRequest & { databasePath: string; absent?: ReadonlySet<string> },
  covered?: Set<string>,
): UsageCostRefreshState | undefined {
  let publisher: UsageCostRefreshState | undefined;
  if (!params.sessionFiles?.length || !usageCostRefreshes.size) {
    return enqueueUsageCostCacheRefresh(params);
  }
  const { aliases } = usagePublicationFiles(stores, params.databasePath);
  const sessionFiles = params.sessionFiles.filter((file) => {
    const candidates = aliases(file);
    for (const [signal, refreshes] of usageCostRefreshes) {
      const state = refreshes.get(params.databasePath);
      if (
        signal?.aborted ||
        !state ||
        (typeof state.config !== "function" && state.config !== params.config)
      ) {
        continue;
      }
      const active = candidates.find(
        (candidate) =>
          state.dirtySessionFiles.has(candidate) && hasUsagePublication(state, candidate),
      );
      if (active !== undefined) {
        // Only the Gateway lifetime coalesces dirty writes. It drains after
        // connection work and backfills on restart, even if this reader exits.
        covered?.add(active);
        state.requestedSessionFiles.add(active);
        // A confirmed miss already triggers discovery. Only a live stale
        // source needs a second targeted scan after this batch settles.
        if (!state.pendingSessionFiles.has(active) && !params.absent?.has(file)) {
          state.staleDuringRefresh.set(active, candidates);
        }
        publisher = state;
        return false;
      }
    }
    return true;
  });
  return enqueueUsageCostCacheRefresh({ ...params, sessionFiles }) ?? publisher;
}

function markUsageReportRefreshing(
  result: Extract<UsageCostWorkerResult, { kind: "summary" | "sessions" }>,
) {
  if (result.kind === "summary") {
    if (result.summary.cacheStatus) {
      result.summary.cacheStatus.status = "refreshing";
    }
    return;
  }
  result.cacheStatus.status = "refreshing";
  for (const summary of result.summaries) {
    if (summary?.staleSince !== undefined) {
      summary.refreshing = true;
    }
  }
}

export async function runUsageReportAfterRefresh<
  T extends Extract<UsageCostWorkerResult, { kind: "summary" | "sessions" }>,
>(
  prepared: PreparedUsageCostWorker,
  params: {
    config?: OpenClawConfig;
    agentId: string;
    publicationDeadline?: number;
    sessionFiles?: string[];
  },
  run: () => Promise<T>,
  losses = collectMissingTranscripts(),
  onInterim?: (result: T) => void,
): Promise<T> {
  const deadline = params.publicationDeadline ?? createUsageCostPublicationDeadline();
  const remaining = () => Math.max(0, deadline - monotonicNow());
  const request = (result: T) => {
    const wholeActor =
      prepared.memory !== undefined &&
      result.kind === "summary" &&
      !result.staleSessionFiles.length &&
      (result.summary.cacheStatus?.staleFiles ?? 0) > 0;
    if (!wholeActor && !result.staleSessionFiles.length && !result.invalidRows.length) {
      return undefined;
    }
    return requestUsageReportRepair(prepared.stores, {
      config: params.config,
      agentId: params.agentId,
      storePath: prepared.location.storePath,
      sessionFiles: wholeActor ? undefined : result.staleSessionFiles,
      absent: losses.absent,
      rebuildRows: result.invalidRows,
      ...(wholeActor ? { staleFiles: result.summary.cacheStatus?.staleFiles } : {}),
      databasePath: prepared.location.databasePath,
      env: prepared.location.env,
      sessionActor: prepared.sessionActor,
    });
  };
  const signal = prepared.reportSignal ?? getAsyncWorkSignal();
  const read = async (first: boolean) => {
    const result = await run();
    signal?.throwIfAborted();
    losses.filterMissing(
      result,
      params.sessionFiles,
      first && result.kind === "summary" && !prepared.memory,
    );
    return result;
  };
  await flushPendingUsageCostRefresh(prepared, losses, {
    sessionFiles: params.sessionFiles,
    maxPublicationWaitMs: remaining(),
    dirtyOnly: true,
  });
  const first = await read(true);
  const refresh = request(first);
  if (!refresh) {
    return first;
  }
  if (first.staleSessionFiles.length) {
    onInterim?.(first);
    await flushPendingUsageCostRefresh(prepared, losses, {
      sessionFiles: params.sessionFiles,
      repairFiles: first.staleSessionFiles,
      maxPublicationWaitMs: remaining(),
    });
  } else if (prepared.memory && params.publicationDeadline !== undefined && refresh.completion) {
    const failure = await waitForUsageCostPublication(refresh.completion, remaining(), signal);
    if (failure) {
      losses.handleMissing(failure.error);
    }
  } else {
    return first;
  }
  const second = await read(false);
  if (request(second) && second.staleSessionFiles.length > 0) {
    markUsageReportRefreshing(second);
  }
  return second;
}

type SessionCostReadParams = {
  sessions: Array<{
    sessionId?: string;
    sessionFile: string;
  }>;
  config?: OpenClawConfig;
  agentId: string;
  startMs?: number;
  endMs?: number;
  includeUntimestamped?: boolean;
  dayBucket?: UsageDailyBucket;
  requestRefresh?: boolean;
  maxPublicationWaitMs?: number;
  reportBudgetBytes?: number;
};

export async function loadSessionCostSummariesFromCache(params: SessionCostReadParams): Promise<{
  summaries: Array<SessionCostSummary | null>;
  cacheStatus: UsageCacheStatus;
  remainingReportBytes?: number;
}> {
  const result = await loadSessionCostResultFromCache(params);
  return {
    summaries: result.summaries,
    cacheStatus: result.cacheStatus,
    remainingReportBytes: result.remainingReportBytes,
  };
}

function loadSessionCostResultFromCache(params: SessionCostReadParams) {
  const prepared = prepareUsageCostWorker({
    ...params,
    sessionFiles: params.sessions.map((session) => session.sessionFile),
  });
  return loadCapturedSessionCostSummariesFromCache(params, prepared);
}

export async function loadCapturedSessionCostSummariesFromCache(
  params: SessionCostReadParams,
  prepared: PreparedUsageCostWorker,
): Promise<Extract<UsageCostWorkerResult, { kind: "sessions" }>> {
  const { databasePath, storePath } = prepared.location;
  const losses = collectMissingTranscripts();
  const { missing } = losses;
  const sessionFiles = params.sessions.map((session) => session.sessionFile);
  await flushPendingUsageCostRefresh(prepared, losses, {
    sessionFiles,
    maxPublicationWaitMs: params.maxPublicationWaitMs,
  });
  const pricingFingerprint = await resolveUsageCostPricingFingerprint(
    prepared.config,
    prepared.agentDir,
  );
  const result = await runUsageCostWorker(prepared, {
    kind: "sessions",
    pricingFingerprint,
    sessions: params.sessions,
    startMs: params.startMs,
    endMs: params.endMs,
    includeUntimestamped: params.includeUntimestamped,
    reportBudgetBytes: params.reportBudgetBytes,
    dayBucket: resolveUsageCostWorkerDayBucket(params.dayBucket),
  });
  if (result.kind !== "sessions") {
    throw new Error("Usage worker returned an invalid session summary");
  }
  losses.filterMissing(result, sessionFiles);
  const { cacheStatus, staleSessionFiles } = result;
  const refreshRequested =
    params.requestRefresh !== false &&
    staleSessionFiles.length > 0 &&
    requestUsageReportRepair(prepared.stores, {
      config: params.config,
      agentId: params.agentId,
      storePath,
      sessionFiles: staleSessionFiles,
      absent: losses.absent,
      rebuildRows: result.invalidRows,
      databasePath,
      env: prepared.location.env,
      sessionActor: prepared.sessionActor,
    });
  if (
    staleSessionFiles.length > 0 &&
    (refreshRequested ||
      (prepared.memory
        ? isSessionActorUsageRefreshRunning(prepared.memory)
        : await isSessionCostUsageRefreshRunning(params.agentId, databasePath)))
  ) {
    markUsageReportRefreshing(result);
  }
  if (missing.size > 0) {
    cacheStatus.status = "partial";
  }
  return result;
}

export async function loadSessionUsageOverviewFromCache(params: {
  families: UsageCostWorkerSession[][];
  config?: OpenClawConfig;
  agentId: string;
  startMs: number;
  endMs: number;
  includeUntimestamped?: boolean;
  dayBucket?: UsageDailyBucket;
}): Promise<UsageOverviewLoad> {
  const sessions = params.families.flat();
  const prepared = prepareUsageCostWorker({
    ...params,
    sessionFiles: sessions.map((session) => session.sessionFile),
  });
  if (prepared.memory) {
    return foldUsageOverviewFamilies(
      params.families,
      await loadCapturedSessionCostSummariesFromCache(
        { ...params, sessions, maxPublicationWaitMs: USAGE_REPORT_REFRESH_WAIT_MS },
        prepared,
      ),
    );
  }
  const pricingFingerprint = await resolveUsageCostPricingFingerprint(
    prepared.config,
    prepared.agentDir,
  );
  const families = compactUsageOverviewFamilies(params.families);
  const result = await runUsageCostWorker(prepared, {
    kind: "overview",
    pricingFingerprint,
    ...families,
    startMs: params.startMs,
    endMs: params.endMs,
    includeUntimestamped: params.includeUntimestamped,
    dayBucket: resolveUsageCostWorkerDayBucket(params.dayBucket),
  });
  if (result.kind !== "overview") {
    throw new Error("Usage worker returned an invalid overview");
  }
  const { batch, ...status } = result;
  const refreshing =
    (status.staleSessionFiles.length > 0 || status.invalidRows.length > 0) &&
    requestUsageReportRepair(prepared.stores, {
      config: params.config,
      agentId: params.agentId,
      storePath: prepared.location.storePath,
      databasePath: prepared.location.databasePath,
      env: prepared.location.env,
      sessionFiles: status.staleSessionFiles,
      rebuildRows: status.invalidRows,
    });
  if (refreshing) {
    status.cacheStatus.status = "refreshing";
  }
  return { ...status, usage: { kind: "packed", batch, refreshing: Boolean(refreshing) } };
}

export type UsageOverviewSqlLoad =
  | Extract<UsageCostWorkerResult, { kind: "overview-sql"; refusal: unknown }>
  | (Extract<UsageCostWorkerResult, { kind: "overview-sql"; report: unknown }> & {
      queued: number;
    });

export async function loadUsageOverviewSqlFromCache(params: {
  config?: OpenClawConfig;
  agentId: string;
  startMs: number;
  endMs: number;
  dayBucket?: UsageDailyBucket;
  grouping: "instance" | "family";
  page: UsageOverviewSqlPageOrder;
  viewer?: UsageOverviewSqlViewer;
  creatorKeys?: string[];
  includeUntimestamped?: boolean;
}): Promise<UsageOverviewSqlLoad> {
  const prepared = prepareUsageCostWorker(params);
  if (prepared.memory) {
    return { kind: "overview-sql", refusal: "private-sessions" };
  }
  const result = await runUsageCostWorker(prepared, {
    kind: "overview-sql",
    startMs: params.startMs,
    endMs: params.endMs,
    dayBucket: resolveUsageCostWorkerDayBucket(params.dayBucket),
    grouping: params.grouping,
    page: params.page,
    ...(params.viewer ? { viewer: params.viewer } : {}),
    ...(params.creatorKeys ? { creatorKeys: params.creatorKeys } : {}),
    ...(params.includeUntimestamped ? { includeUntimestamped: true } : {}),
  });
  if (result.kind !== "overview-sql") {
    throw new Error("Usage worker returned an invalid overview");
  }
  if ("refusal" in result) {
    return result;
  }
  const covered = new Set<string>();
  if (result.staleSessionFiles.length > 0) {
    requestUsageReportRepair(
      prepared.stores,
      {
        config: params.config,
        agentId: params.agentId,
        storePath: prepared.location.storePath,
        databasePath: prepared.location.databasePath,
        env: prepared.location.env,
        sessionFiles: result.staleSessionFiles,
        rebuildRows: [],
      },
      covered,
    );
  }
  return {
    ...result,
    queued: params.page.creatorsOnly
      ? result.staleSessionFiles.length
      : usageCostRefreshQueueSize(prepared.location.databasePath, covered),
  };
}

export async function loadUsageLatencyFromCache(params: {
  config?: OpenClawConfig;
  agentId: string;
  startMs?: number;
  endMs?: number;
  population?: string[];
  rows: string[][];
}): Promise<Extract<UsageCostWorkerResult, { kind: "latency" }> | undefined> {
  const prepared = prepareUsageCostWorker(params);
  if (prepared.memory) {
    return undefined;
  }
  const result = await runUsageCostWorker(prepared, {
    kind: "latency",
    startMs: params.startMs,
    endMs: params.endMs,
    population: params.population,
    rows: params.rows,
  });
  if (result.kind !== "latency") {
    throw new Error("Usage worker returned an invalid latency");
  }
  return result;
}

export function requestCostUsageCacheRefresh(params: UsageCostRefreshRequest): void {
  enqueueUsageCostCacheRefresh(params);
}

function enqueueUsageCostCacheRefresh(
  params: UsageCostRefreshRequest,
): UsageCostRefreshState | undefined {
  const scopeSignal = getAsyncWorkSignal();
  if (scopeSignal?.aborted) {
    return undefined;
  }
  const databasePath = resolveUsageCostRefreshDatabasePath(params);
  const now = monotonicNow();
  const scopeKey = memoryFailureKey(databasePath, params);
  if (
    (usageCostMemoryFailures.peek(scopeKey) ?? 0) > now ||
    (!params.sessionFiles && (usageCostMemoryFailures.peek(`${scopeKey}:discovery`) ?? 0) > now)
  ) {
    return undefined;
  }
  const unreadable = readUnreadableUsageSources(scopeKey, now);
  const ready = (file: string) =>
    !unreadable.has(file) &&
    (usageCostMemoryFailures.peek(memoryFailureKey(databasePath, params, file)) ?? 0) <= now;
  const sessionFiles = params.sessionFiles?.filter(ready);
  const rebuildRows = params.rebuildRows?.filter(({ key }) => ready(key));
  if (
    (sessionFiles?.length === 0 ||
      (!sessionFiles && params.staleFiles !== undefined && params.staleFiles <= unreadable.size)) &&
    !rebuildRows?.length
  ) {
    return undefined;
  }
  const request = { ...params, sessionFiles, rebuildRows };
  const queueKey = databasePath;
  const refreshes = usageCostRefreshes.get(scopeSignal) ?? new Map<string, UsageCostRefreshState>();
  const existing = refreshes.get(queueKey);
  if (existing) {
    mergeUsageCostRefreshRequest(existing, request);
    existing.resume?.();
    return existing;
  }

  const state: UsageCostRefreshState = {
    agentId: params.agentId,
    config: params.config,
    databasePath,
    queueKey,
    statePath: resolveOpenClawStateSqlitePath(params.env ?? process.env),
    env: params.env,
    sessionActor: params.sessionActor,
    fullRefreshRequested: false,
    pendingSessionFiles: new Map(),
    deferredArchives: new Map(),
    pendingRebuildRows: new Map(),
    storePath: params.storePath,
    dirtySessionFiles: new Set(),
    requestedSessionFiles: new Set(),
    staleDuringRefresh: new Map(),
    readingSessionFiles: new Map(),
    readingAliases: new Map(),
    lossReaders: new Set(),
    runningSessionFiles: new Map(),
    agentBusy: false,
    idleAt: monotonicNow(),
  };
  mergeUsageCostRefreshRequest(state, request);
  usageCostRefreshes.set(scopeSignal, refreshes);
  refreshes.set(queueKey, state);
  state.completion = trackAsyncWork(() => runQueuedUsageCostRefresh(state, refreshes, scopeSignal));
  return state;
}

function mergeUsageCostRefreshRequest(
  state: UsageCostRefreshState,
  params: UsageCostRefreshRequest,
): void {
  if (typeof state.config !== "function") {
    state.config = params.config ?? state.config;
  }
  state.agentId = params.agentId;
  state.storePath = params.storePath;
  for (const row of params.rebuildRows ?? []) {
    state.pendingRebuildRows.set(row.key, row);
    state.pendingSessionFiles.set(row.key, null);
  }
  if (!params.sessionFiles) {
    state.fullRefreshRequested = true;
    state.publishRequested ||= params.publish === true;
    return;
  }
  const now = monotonicNow();
  for (let sessionFile of params.sessionFiles) {
    if (!state.readingSessionFiles.has(sessionFile)) {
      for (const active of state.readingAliases.get(sessionFile) ?? []) {
        if (state.readingSessionFiles.get(active.file) === active) {
          sessionFile = active.file;
          break;
        }
      }
    }
    if (params.coalesce) {
      state.dirtySessionFiles.add(sessionFile);
    } else {
      state.requestedSessionFiles.add(sessionFile);
    }
    const pending = state.pendingSessionFiles.get(sessionFile);
    state.pendingSessionFiles.set(
      sessionFile,
      params.coalesce && pending !== null
        ? { firstAt: pending?.firstAt ?? now, lastAt: now }
        : null,
    );
  }
}

function usageCostRefreshDueAt(
  state: UsageCostRefreshState,
  file: string,
  pending: UsageCostRefreshWindow,
): number {
  const quietAt =
    state.agentBusy && state.dirtySessionFiles.has(file)
      ? Infinity
      : Math.max(pending.lastAt, state.idleAt) + USAGE_COST_PUBLICATION_QUIET_MS;
  return Math.min(pending.firstAt + USAGE_COST_PUBLICATION_MAX_WAIT_MS, quietAt);
}

function usageCostRefreshDelay(state: UsageCostRefreshState, now: number, file?: string): number {
  if (
    (file === undefined && (state.readingSessionFiles.size > 0 || state.fullRefreshRequested)) ||
    (file !== undefined && state.readingSessionFiles.has(file))
  ) {
    return 0;
  }
  const delays =
    file === undefined
      ? state.pendingSessionFiles.entries()
      : [[file, state.pendingSessionFiles.get(file)] as const];
  let delay = Infinity;
  for (const [pendingFile, pending] of delays) {
    if (!pending) {
      return 0;
    }
    delay = Math.min(delay, usageCostRefreshDueAt(state, pendingFile, pending) - now);
  }
  return Math.max(0, delay);
}

function waitForUsageCostRefresh(
  signal: AbortSignal | undefined,
  delayMs: number,
  state?: UsageCostRefreshState,
): Promise<void> {
  return new Promise((resolve) => {
    const timer = Number.isFinite(delayMs) ? setTimeout(finish, delayMs) : undefined;
    timer?.unref?.();
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      if (state) {
        state.resume = undefined;
      }
      resolve();
    }
    if (state) {
      state.resume = finish;
    }
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted) {
      finish();
    }
  });
}

function usageCostRetryWindow(
  state: UsageCostRefreshState,
  file: string,
): UsageCostRefreshWindow | null {
  const running = state.runningSessionFiles;
  if (running === "all" || !running.has(file)) {
    return null;
  }
  const selected = running.get(file);
  const queued = state.pendingSessionFiles.get(file);
  if (selected === null || queued === null) {
    return null;
  }
  return selected && queued
    ? { firstAt: selected.firstAt, lastAt: queued.lastAt }
    : (queued ?? selected ?? null);
}

function requeueUsageRepair(
  state: UsageCostRefreshState,
  file: string,
  phase: "recovery" | "settlement",
): boolean {
  const aliases =
    state.staleDuringRefresh.get(file) ??
    (phase === "recovery" && state.requestedSessionFiles.has(file) ? [file] : undefined);
  if (!aliases) {
    return false;
  }
  // A queued SQLite alias owns the next publication. Keep its deadline
  // and carry the report's request through a failed discovery scan.
  const queued = aliases.find((alias) => state.pendingSessionFiles.has(alias));
  if (queued !== undefined) {
    state.requestedSessionFiles.add(queued);
    return false;
  }
  state.pendingSessionFiles.set(file, usageCostRetryWindow(state, file));
  return true;
}

async function runQueuedUsageCostRefresh(
  state: UsageCostRefreshState,
  refreshes: Map<string, UsageCostRefreshState>,
  signal: AbortSignal | undefined,
): Promise<{ error: unknown } | void> {
  let busyRetryDelayMs = USAGE_COST_REFRESH_RETRY_MIN_MS;
  let retryAt = 0;
  const { deferredArchives } = state;
  const reselectedArchives = new Map<string, string>();
  let recoveredPartialFailure = false;
  let failure: { error: unknown } | undefined;
  const hasReader = () => state.readingSessionFiles.size > 0;
  const hasWork = () =>
    state.fullRefreshRequested || state.pendingSessionFiles.size > 0 || hasReader();
  const offActivity = observeAgentRunActivity(state.agentId, (busy) => {
    state.agentBusy = busy;
    if (!busy) {
      state.idleAt = monotonicNow();
    }
    state.resume?.();
  });
  try {
    do {
      await waitForUsageCostRefresh(
        signal,
        Math.max(retryAt - monotonicNow(), usageCostRefreshDelay(state, monotonicNow())),
        state,
      );
      if (signal?.aborted) {
        return;
      }
      if (monotonicNow() < retryAt || usageCostRefreshDelay(state, monotonicNow()) > 0) {
        continue;
      }
      let release: (() => void) | null = null;
      if (!hasReader() && !state.sessionActor) {
        const wake = new AbortController();
        state.resume = () => {
          if (hasReader()) {
            wake.abort();
          }
        };
        release = await backgroundRefreshes.acquire({
          signal: signal ? AbortSignal.any([signal, wake.signal]) : wake.signal,
        });
        state.resume = undefined;
      }
      const ready = () =>
        (release !== null || state.sessionActor || hasReader()) &&
        usageCostRefreshDelay(state, monotonicNow()) === 0;
      let partialBatch = false;
      const selected: UsageCostRefreshBatch = new Map();
      try {
        if (signal?.aborted) {
          return;
        }
        if (!ready()) {
          continue;
        }
        const deletion = await readAgentDeletionJournalStatusInWorker(
          state.agentId,
          { path: state.statePath, env: state.env },
          signal,
        );
        if (signal?.aborted || deletion !== "absent") {
          return;
        }
        if (ready()) {
          let priorityFiles = [...state.readingSessionFiles.keys()];
          if (state.fullRefreshRequested && !priorityFiles.length && reselectedArchives.size) {
            const now = monotonicNow();
            priorityFiles = [...reselectedArchives.keys()].filter(
              (file) =>
                state.pendingSessionFiles.has(file) &&
                usageCostRefreshDelay(state, now, file) === 0,
            );
          }
          const fullRefreshRequested = priorityFiles.length === 0 && state.fullRefreshRequested;
          partialBatch = !fullRefreshRequested;
          if (fullRefreshRequested) {
            for (const file of state.pendingSessionFiles.keys()) {
              if (
                !state.dirtySessionFiles.has(file) &&
                !state.requestedSessionFiles.has(file) &&
                !deferredArchives.has(file) &&
                !reselectedArchives.has(file)
              ) {
                state.pendingSessionFiles.delete(file);
              }
            }
          } else {
            for (const file of priorityFiles.length
              ? priorityFiles
              : state.pendingSessionFiles.keys()) {
              const now = monotonicNow();
              if (usageCostRefreshDelay(state, now, file) > 0) {
                continue;
              }
              const pending = state.pendingSessionFiles.get(file);
              selected.set(
                file,
                pending && usageCostRefreshDueAt(state, file, pending) <= now ? null : pending,
              );
              state.pendingSessionFiles.delete(file);
              if (selected.size === USAGE_COST_REFRESH_BATCH_SIZE) {
                break;
              }
            }
          }
          if (partialBatch && selected.size === 0) {
            continue;
          }
          const rebuildRows = [...state.pendingRebuildRows.values()];
          const publish = fullRefreshRequested && state.publishRequested === true;
          if (fullRefreshRequested) {
            state.fullRefreshRequested = false;
            state.publishRequested = false;
          }
          state.runningSessionFiles = fullRefreshRequested ? "all" : selected;
          const sessionFiles = [...selected.keys()];
          const missing: string[] = [];
          const sources: UsageCostPublicationSources = {};
          const result = await refreshCostUsageCacheForAgent({
            // The Gateway keeps the store that owns the queued write, but a
            // pricing reload can change its estimate before the quiet window ends.
            config: typeof state.config === "function" ? state.config() : state.config,
            agentId: state.agentId,
            databasePath: state.databasePath,
            storePath: state.storePath,
            sessionFiles: fullRefreshRequested ? undefined : sessionFiles,
            deferredArchives,
            reselectedArchives,
            background: true,
            maxFiles: USAGE_COST_REFRESH_BATCH_SIZE,
            onMissingTranscripts: (files) => {
              missing.push(...files);
              if (!failure) {
                state.fullRefreshRequested = true;
              }
            },
            onArchiveSources: (archives, missingPaths, archiveSessionIds) => {
              sources.archiveSessionIds = archiveSessionIds;
              sources.archives = archives;
              sources.missingPaths = missingPaths;
            },
            onUnreadableTranscripts: (files, selectors = files) => {
              if (files.length) {
                rememberUnreadableUsageSources(state, files);
              }
              sources.unreadable = new Set([...files, ...selectors]);
              missing.push(...sources.unreadable);
            },
            onRemaining: (files) => {
              for (const { sessionFile, rollupId, sourcePath } of files) {
                if (sourcePath) {
                  for (const reader of state.readingSessionFiles.get(sessionFile)?.readers ?? []) {
                    reader.linkArchives([[sessionFile, sourcePath]]);
                  }
                }
                state.pendingSessionFiles.set(
                  sessionFile,
                  usageCostRetryWindow(state, sessionFile),
                );
                if (state.pendingRebuildRows.has(rollupId)) {
                  state.pendingSessionFiles.set(rollupId, null);
                }
              }
            },
            rebuildRows,
            ...(state.pendingForkRecount ? { forkRecount: state.pendingForkRecount } : {}),
            onForkRecount: (forks) => {
              state.pendingForkRecount = forks;
            },
            env: state.env,
            sessionActor: state.sessionActor,
            publish,
          }).catch((error: unknown) => {
            if (!(error instanceof MissingUsageTranscriptsError)) {
              throw error;
            }
            if (partialBatch && !failure) {
              state.fullRefreshRequested = true;
            }
            for (const file of error.sessionFiles) {
              if (state.pendingSessionFiles.has(file)) {
                continue;
              }
              missing.push(file);
              state.dirtySessionFiles.delete(file);
              state.pendingRebuildRows.delete(file);
            }
          });
          if (signal?.aborted) {
            return;
          }
          if (missing.length > 0 || sources.missingPaths?.size) {
            for (const record of state.lossReaders) {
              record(missing, state, sources);
            }
            for (const file of missing) {
              if (!state.pendingSessionFiles.has(file)) {
                state.readingSessionFiles.get(file)?.resolve();
                state.readingSessionFiles.delete(file);
              }
            }
          }
          if (result === "busy") {
            if (fullRefreshRequested) {
              state.fullRefreshRequested ||= fullRefreshRequested;
              state.publishRequested ||= publish;
            } else {
              const retries = sessionFiles.map((file) => {
                const window = usageCostRetryWindow(state, file);
                state.pendingSessionFiles.delete(file);
                return [file, window] as const;
              });
              state.pendingSessionFiles = new Map([...retries, ...state.pendingSessionFiles]);
            }
            retryAt = monotonicNow() + busyRetryDelayMs;
            busyRetryDelayMs = Math.min(busyRetryDelayMs * 2, USAGE_COST_REFRESH_RETRY_MAX_MS);
            continue;
          }
          for (const row of rebuildRows) {
            if (
              (fullRefreshRequested || selected.has(row.key)) &&
              !state.pendingSessionFiles.has(row.key) &&
              state.pendingRebuildRows.get(row.key) === row
            ) {
              state.pendingRebuildRows.delete(row.key);
            }
          }
          for (const file of sessionFiles) {
            if (!state.pendingSessionFiles.has(file)) {
              // A report can see a restored file after the batch selected it as
              // missing. Preserve that newer request unless the worker couldn't read it.
              if (!sources.unreadable?.has(file) && requeueUsageRepair(state, file, "settlement")) {
                continue;
              }
              state.requestedSessionFiles.delete(file);
              state.dirtySessionFiles.delete(file);
              const published = sources.archives?.get(file) ?? file;
              state.readingSessionFiles
                .get(file)
                ?.resolve(published, sources.archiveSessionIds?.get(published));
              state.readingSessionFiles.delete(file);
            }
          }
          busyRetryDelayMs = USAGE_COST_REFRESH_RETRY_MIN_MS;
        }
      } catch (error) {
        const memoryFailure = isUsageCostMemoryFailure(error);
        if (signal?.aborted && (!memoryFailure || error instanceof AggregateError)) {
          if (
            !(error instanceof AggregateError) &&
            (error === signal.reason || isAbortError(error))
          ) {
            return;
          }
          for (const completion of state.readingSessionFiles.values()) {
            completion.reject(error);
          }
          state.readingSessionFiles.clear();
        }
        logger.warn(`background refresh failed: ${formatErrorMessage(error)}`, { error });
        if (memoryFailure) {
          const retryAfter = monotonicNow() + USAGE_COST_MEMORY_RETRY_MS;
          const scopeKey = memoryFailureKey(state.databasePath, state);
          state.fullRefreshRequested = false;
          if (!partialBatch) {
            usageCostMemoryFailures.set(scopeKey, retryAfter);
            for (const completion of state.readingSessionFiles.values()) {
              completion.resolve();
            }
            state.readingSessionFiles.clear();
            return;
          }
          usageCostMemoryFailures.set(`${scopeKey}:discovery`, retryAfter);
          for (const file of selected.keys()) {
            usageCostMemoryFailures.set(
              memoryFailureKey(state.databasePath, state, file),
              retryAfter,
            );
          }
        } else if (signal?.aborted) {
          return { error };
        } else if (partialBatch && !recoveredPartialFailure && !failure) {
          recoveredPartialFailure = true;
          for (const file of selected.keys()) {
            requeueUsageRepair(state, file, "recovery");
          }
          state.fullRefreshRequested ||= "recovery";
          continue;
        } else {
          // A failed scan or retry settles only its batch. Other reports can
          // have delegated files here that are still inside their quiet window.
          failure ??= { error };
          // A live reader can retry before discovery. Retire only the recovery
          // scan from that attempt, never a separately requested full refresh.
          if (state.fullRefreshRequested === "recovery") {
            state.fullRefreshRequested = false;
          }
          if (!partialBatch) {
            if (state.runningSessionFiles !== "all" || !state.pendingSessionFiles.size) {
              return failure;
            }
            state.fullRefreshRequested = false;
            continue;
          }
        }
        for (const file of selected.keys()) {
          if (memoryFailure) {
            state.pendingSessionFiles.delete(file);
            state.readingSessionFiles.get(file)?.resolve();
          } else if (state.pendingSessionFiles.has(file)) {
            continue;
          } else {
            state.readingSessionFiles.get(file)?.reject(error);
          }
          state.readingSessionFiles.delete(file);
          // A report can discover stale data while the last attempt runs.
          // Settle its readers but keep that new request, without restarting discovery.
          if (!memoryFailure && requeueUsageRepair(state, file, "settlement")) {
            continue;
          }
          deferredArchives.delete(file);
          reselectedArchives.delete(file);
          state.pendingRebuildRows.delete(file);
          state.requestedSessionFiles.delete(file);
          state.dirtySessionFiles.delete(file);
        }
      } finally {
        state.runningSessionFiles = new Map();
        state.staleDuringRefresh.clear();
        release?.();
      }
    } while (hasWork());
    return failure;
  } finally {
    offActivity();
    for (const completion of state.readingSessionFiles.values()) {
      if (signal?.aborted) {
        completion.resolve();
        continue;
      }
      completion.reject(
        failure?.error ??
          new Error("Usage refresh ended before the requested session was refreshed"),
      );
    }
    refreshes.delete(state.queueKey);
    if (refreshes.size === 0) {
      usageCostRefreshes.delete(signal);
    }
  }
}
