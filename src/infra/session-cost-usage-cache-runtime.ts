import type { SessionActorStorageBinding } from "../config/sessions/session-actor-storage-binding.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { getAsyncWorkSignal, trackAsyncWork } from "../shared/async-work-scope.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { monotonicNow } from "../shared/monotonic-time.js";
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

const USAGE_COST_REFRESH_RETRY_MIN_MS = 50;
const USAGE_COST_PUBLICATION_QUIET_MS = 30_000;
const USAGE_COST_PUBLICATION_MAX_WAIT_MS = 5 * 60_000;
const USAGE_COST_REFRESH_RETRY_MAX_MS = 5_000;
const USAGE_COST_MEMORY_RETRY_MS = 5 * 60_000;
// Reports wait this long for the refreshes they request; it stays inside the 15-second
// usage request budget so a slow refresh still returns the report.
const USAGE_REPORT_REFRESH_WAIT_MS = 10_000;
const logger = createSubsystemLogger("usage-cost-cache");

type UsageCostRefreshState = {
  agentId: string;
  config?: OpenClawConfig;
  databasePath: string;
  statePath: string;
  queueKey: string;
  env?: NodeJS.ProcessEnv;
  sessionActor?: SessionActorStorageBinding;
  fullRefreshRequested: boolean;
  error?: unknown;
  lossReaders: Set<(error: MissingUsageTranscriptsError) => void>;
  pendingSessionFiles: Map<string, { firstAt: number; lastAt: number } | null>;
  pendingRebuildRows: Map<string, SessionCostUsageRollupRow>;
  storePath: string;
  dirtySessionFiles: Set<string>;
  readingSessionFiles: Map<string, Deferred>;
  runningSessionFiles: Set<string> | "all";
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
  /** Coalesce transcript publications until an idle gap or deadline; reads flush them. */
  coalesce?: boolean;
};

// Only active queues retain their scope; one owner cannot adopt another owner's work.
const usageCostRefreshes = new Map<AbortSignal | undefined, Map<string, UsageCostRefreshState>>();
const usageCostMemoryFailures = new LruCache<number>(256);

function memoryFailureKey(
  databasePath: string,
  { agentId, storePath }: Pick<UsageCostRefreshRequest, "agentId" | "storePath">,
  file?: string,
): string {
  return JSON.stringify([databasePath, normalizeAgentId(agentId), storePath, file]);
}

function isUsageCostRefreshQueued(databasePath: string): boolean {
  return usageCostRefreshes.get(getAsyncWorkSignal())?.has(databasePath) === true;
}

/**
 * Transcripts this scope's usage refresh of the database still owes rows for; a full refresh
 * counts once. Coalesced append publications are left out (the append transaction already
 * counted them), unless a reader since asked for the file (its pending entry is then immediate).
 */
function usageCostRefreshQueueSize(databasePath: string): number {
  const state = usageCostRefreshes.get(getAsyncWorkSignal())?.get(databasePath);
  if (!state) {
    return 0;
  }
  const files = new Set<string>();
  for (const [file, pending] of state.pendingSessionFiles) {
    if (pending === null || !state.dirtySessionFiles.has(file)) {
      files.add(file);
    }
  }
  if (state.runningSessionFiles === "all") {
    return Math.max(files.size, 1);
  }
  for (const file of state.runningSessionFiles) {
    if (!state.dirtySessionFiles.has(file)) {
      files.add(file);
    }
  }
  return files.size + (state.fullRefreshRequested && files.size === 0 ? 1 : 0);
}

function collectMissingTranscripts() {
  const missing = new Set<string>();
  const record = (files: string[]) => {
    for (const file of files) {
      missing.add(file);
    }
  };
  const handleMissing = (error: unknown) => {
    if (!(error instanceof MissingUsageTranscriptsError)) {
      throw error;
    }
    record(error.sessionFiles);
  };
  return { missing, handleMissing, record };
}

async function flushPendingUsageCostRefresh(
  prepared: PreparedUsageCostWorker,
  onPublicationError: (error: unknown) => void,
  sessionFiles?: string[],
  maxPublicationWaitMs = Infinity,
): Promise<void> {
  const signal = getAsyncWorkSignal();
  signal?.throwIfAborted();
  if (maxPublicationWaitMs <= 0) {
    return;
  }
  const key = prepared.location.databasePath;
  const watching: UsageCostRefreshState[] = [];
  const recordLoss = (error: MissingUsageTranscriptsError) => {
    if (!sessionFiles || error.sessionFiles.some((file) => sessionFiles.includes(file))) {
      onPublicationError(error);
    }
  };
  const pending: Promise<void>[] = [];
  for (const refreshes of usageCostRefreshes.values()) {
    const state = refreshes.get(key);
    if (!state) {
      continue;
    }
    const before = pending.length;
    // Aggregate reads flush dirty publications; keyed reads need only their sessions.
    for (const file of sessionFiles ?? state.dirtySessionFiles) {
      if (
        !state.fullRefreshRequested &&
        state.runningSessionFiles !== "all" &&
        !state.runningSessionFiles.has(file) &&
        !state.pendingSessionFiles.has(file)
      ) {
        continue;
      }
      let completion = state.readingSessionFiles.get(file);
      if (!completion) {
        completion = createDeferredCore();
        state.readingSessionFiles.set(file, completion);
      }
      if (state.pendingSessionFiles.has(file)) {
        state.pendingSessionFiles.set(file, null);
      }
      pending.push(completion.promise.catch(onPublicationError));
    }
    if (pending.length > before) {
      state.lossReaders.add(recordLoss);
      watching.push(state);
    }
    state.resume?.();
  }
  if (pending.length === 0) {
    return;
  }
  // Reports can serve the last committed projection after their wait budget;
  // exact reads keep awaiting their selected sessions. Publication owns the refresh.
  const waiting = new AbortController();
  const stopWaiting = () => waiting.abort();
  signal?.addEventListener("abort", stopWaiting, { once: true });
  try {
    await Promise.race([
      Promise.all(pending),
      waitForUsageCostRefresh(waiting.signal, maxPublicationWaitMs),
    ]);
    signal?.throwIfAborted();
  } finally {
    for (const state of watching) {
      state.lossReaders.delete(recordLoss);
    }
    signal?.removeEventListener("abort", stopWaiting);
    stopWaiting();
  }
}

export async function loadCostUsageSummary(params: {
  startMs?: number;
  endMs?: number;
  dayBucket?: UsageDailyBucket;
  config?: OpenClawConfig;
  agentId: string;
}): Promise<CostUsageSummary> {
  const now = Date.now();
  const defaultStart = new Date(now);
  defaultStart.setDate(defaultStart.getDate() - 29);
  return loadAggregateCostUsageSummary(
    {
      ...params,
      startMs: params.startMs ?? defaultStart.getTime(),
      endMs: params.endMs ?? now,
    },
    true,
  );
}

export async function loadCostUsageSummaryFromCache(params: {
  startMs: number;
  endMs: number;
  dayBucket?: UsageDailyBucket;
  config?: OpenClawConfig;
  agentId: string;
  requestRefresh?: boolean;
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
  const run = async () => {
    const result = await runUsageCostWorker(prepared, {
      pricingFingerprint,
      startMs: params.startMs,
      endMs: params.endMs,
      dayBucket: resolveUsageCostWorkerDayBucket(params.dayBucket),
      kind: "summary",
    });
    if (result.kind !== "summary" || !result.summary.cacheStatus) {
      throw new Error("Usage worker returned an invalid aggregate summary");
    }
    return result;
  };
  let busy = false;
  const losses = collectMissingTranscripts();
  let result: Awaited<ReturnType<typeof run>>;
  if (refreshFirst || params.requestRefresh === false) {
    await flushPendingUsageCostRefresh(prepared, losses.handleMissing);
    if (refreshFirst) {
      const refresh = await refreshCostUsageCacheForAgent({
        config: params.config,
        agentId: params.agentId,
        agentDir: prepared.agentDir,
        databasePath,
        storePath,
        sessionActor: prepared.sessionActor,
        onMissingTranscripts: losses.record,
      }).catch(losses.handleMissing);
      busy = refresh === "busy";
    }
    result = await run();
  } else {
    result = await runUsageReportAfterRefresh(prepared, params, run, losses);
  }
  const { summary, invalidRows } = result;
  const cacheStatus = summary.cacheStatus!;
  if (
    refreshFirst
      ? invalidRows.length > 0
      : params.requestRefresh !== false &&
        cacheStatus.staleFiles > 0 &&
        result.staleSessionFiles.length === 0
  ) {
    // Private sessions report counts without files; refresh the whole actor.
    requestCostUsageCacheRefresh({
      config: params.config,
      agentId: params.agentId,
      storePath,
      rebuildRows: invalidRows,
      sessionActor: prepared.sessionActor,
    });
  }
  if (losses.missing.size > 0) {
    cacheStatus.status = "partial";
  } else if (
    busy ||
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

/**
 * Run a cache report so it covers current transcripts. Pending transcript publications
 * land first; sessions the report finds unsummarized, invalid or older than their
 * transcript are refreshed by the refresh owner, then the report runs once more. A
 * refresh that outlasts the wait leaves the second answer partial; it is not retried.
 */
export async function runUsageReportAfterRefresh<
  T extends Extract<UsageCostWorkerResult, { kind: "summary" | "sessions" }>,
>(
  prepared: PreparedUsageCostWorker,
  params: { config?: OpenClawConfig; agentId: string },
  run: () => Promise<T>,
  { missing, handleMissing } = collectMissingTranscripts(),
): Promise<T> {
  const deadline = monotonicNow() + USAGE_REPORT_REFRESH_WAIT_MS;
  const remaining = () => Math.max(0, deadline - monotonicNow());
  const request = (result: T) =>
    enqueueUsageCostCacheRefresh({
      config: params.config,
      agentId: params.agentId,
      storePath: prepared.location.storePath,
      sessionFiles: result.staleSessionFiles,
      rebuildRows: result.invalidRows,
      databasePath: prepared.location.databasePath,
      env: prepared.location.env,
      sessionActor: prepared.sessionActor,
    });
  const read = async () => {
    const result = await run();
    if (missing.size > 0) {
      result.staleSessionFiles = result.staleSessionFiles.filter((file) => !missing.has(file));
    }
    return result;
  };
  await flushPendingUsageCostRefresh(prepared, handleMissing, undefined, remaining());
  const first = await read();
  if (first.staleSessionFiles.length === 0 && first.invalidRows.length === 0) {
    return first;
  }
  if (!request(first)) {
    return first;
  }
  await flushPendingUsageCostRefresh(prepared, handleMissing, first.staleSessionFiles, remaining());
  const second = await read();
  if (second.staleSessionFiles.length > 0 || second.invalidRows.length > 0) {
    request(second);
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
  const { missing, handleMissing } = collectMissingTranscripts();
  await flushPendingUsageCostRefresh(
    prepared,
    handleMissing,
    params.sessions.map((session) => session.sessionFile),
    params.maxPublicationWaitMs,
  );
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
  if (missing.size > 0) {
    result.staleSessionFiles = result.staleSessionFiles.filter((file) => !missing.has(file));
  }
  const { cacheStatus, staleSessionFiles } = result;
  const refreshRequested =
    params.requestRefresh !== false &&
    staleSessionFiles.length > 0 &&
    enqueueUsageCostCacheRefresh({
      config: params.config,
      agentId: params.agentId,
      storePath,
      sessionFiles: staleSessionFiles,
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
    cacheStatus.status = "refreshing";
    for (const summary of result.summaries) {
      if (summary?.staleSince !== undefined) {
        summary.refreshing = true;
      }
    }
  }
  if (missing.size > 0) {
    cacheStatus.status = "partial";
  }
  return result;
}

/**
 * Read the Usage overview from committed quarter rows: one worker pass per agent,
 * folded per family. Refresh missing or stale instances in the background; waiting
 * here makes report latency depend on transcript size and can exhaust its budget
 * before a large transcript publishes any progress.
 */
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
    // Private sessions keep whole rollups in process memory without month partitions.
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
    enqueueUsageCostCacheRefresh({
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
  return { ...status, usage: { kind: "packed", batch, refreshing } };
}

/** The SQL overview of one agent and its usage refresh queue after the request. */
export type UsageOverviewSqlLoad =
  | Extract<UsageCostWorkerResult, { kind: "overview-sql"; refusal: unknown }>
  | (Extract<UsageCostWorkerResult, { kind: "overview-sql"; report: unknown }> & {
      queued: number;
    });

/**
 * The overview of one agent summed in SQL, or why its sessions need per-session rows:
 * private stores and the refusals of `readUsageOverviewSqlInDatabase`. Sessions without rows
 * refresh in the background.
 */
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
  if (result.staleSessionFiles.length > 0) {
    requestCostUsageCacheRefresh({
      config: params.config,
      agentId: params.agentId,
      storePath: prepared.location.storePath,
      databasePath: prepared.location.databasePath,
      env: prepared.location.env,
      sessionFiles: result.staleSessionFiles,
      rebuildRows: [],
    });
  }
  return { ...result, queued: usageCostRefreshQueueSize(prepared.location.databasePath) };
}

/**
 * Read-time turn latency of one agent: the range p95 and each row's exact p95. Private
 * (memory) stores return nothing and keep the p95 their summaries carry.
 */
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

function enqueueUsageCostCacheRefresh(params: UsageCostRefreshRequest): boolean {
  const scopeSignal = getAsyncWorkSignal();
  if (scopeSignal?.aborted) {
    return false;
  }
  const databasePath =
    params.sessionActor?.path ??
    resolveOpenClawAgentSqlitePath({
      agentId: normalizeAgentId(params.agentId),
      path: params.databasePath,
      env: params.env,
    });
  const now = monotonicNow();
  const scopeKey = memoryFailureKey(databasePath, params);
  if (
    (usageCostMemoryFailures.peek(scopeKey) ?? 0) > now ||
    (!params.sessionFiles && (usageCostMemoryFailures.peek(`${scopeKey}:discovery`) ?? 0) > now)
  ) {
    return false;
  }
  const ready = (file?: string) =>
    (usageCostMemoryFailures.peek(memoryFailureKey(databasePath, params, file)) ?? 0) <= now;
  const sessionFiles = params.sessionFiles?.filter(ready);
  const rebuildRows = params.rebuildRows?.filter(({ key }) => ready(key));
  if (sessionFiles?.length === 0 && !rebuildRows?.length) {
    return false;
  }
  const request = { ...params, sessionFiles, rebuildRows };
  const queueKey = databasePath;
  const refreshes = usageCostRefreshes.get(scopeSignal) ?? new Map<string, UsageCostRefreshState>();
  const existing = refreshes.get(queueKey);
  if (existing) {
    mergeUsageCostRefreshRequest(existing, request);
    existing.resume?.();
    return true;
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
    pendingRebuildRows: new Map(),
    storePath: params.storePath,
    dirtySessionFiles: new Set(),
    readingSessionFiles: new Map(),
    lossReaders: new Set(),
    runningSessionFiles: new Set(),
    agentBusy: false,
    idleAt: monotonicNow(),
  };
  mergeUsageCostRefreshRequest(state, request);
  usageCostRefreshes.set(scopeSignal, refreshes);
  // Register the initial timer and every retry now, not after a timer fires.
  refreshes.set(queueKey, state);
  void trackAsyncWork(() => runQueuedUsageCostRefresh(state, refreshes, scopeSignal));
  return true;
}

function mergeUsageCostRefreshRequest(
  state: UsageCostRefreshState,
  params: UsageCostRefreshRequest,
): void {
  state.config = params.config ?? state.config;
  state.agentId = params.agentId;
  state.storePath = params.storePath;
  for (const row of params.rebuildRows ?? []) {
    state.pendingRebuildRows.set(row.key, row);
    state.pendingSessionFiles.set(row.key, null);
  }
  if (!params.sessionFiles) {
    state.fullRefreshRequested = true;
    return;
  }
  const now = monotonicNow();
  for (const sessionFile of params.sessionFiles) {
    if (params.coalesce) {
      state.dirtySessionFiles.add(sessionFile);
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
    const quietAt =
      state.agentBusy && state.dirtySessionFiles.has(pendingFile)
        ? Infinity
        : Math.max(pending.lastAt, state.idleAt) + USAGE_COST_PUBLICATION_QUIET_MS;
    delay = Math.min(
      delay,
      Math.min(pending.firstAt + USAGE_COST_PUBLICATION_MAX_WAIT_MS, quietAt) - now,
    );
  }
  return Math.max(0, delay);
}

function waitForUsageCostRefresh(
  signal: AbortSignal | undefined,
  delayMs: number,
  state?: UsageCostRefreshState,
): Promise<void> {
  return new Promise((resolve) => {
    // Zero must remain a real timer so cache reads return before refresh starts.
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

async function runQueuedUsageCostRefresh(
  state: UsageCostRefreshState,
  refreshes: Map<string, UsageCostRefreshState>,
  signal: AbortSignal | undefined,
): Promise<void> {
  let busyRetryDelayMs = USAGE_COST_REFRESH_RETRY_MIN_MS;
  let retryAt = 0;
  let recoveredPartialFailure = false;
  const hasWork = () =>
    state.fullRefreshRequested ||
    state.pendingSessionFiles.size > 0 ||
    state.readingSessionFiles.size > 0;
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
      let partialBatch = false;
      const sessionFiles: string[] = [];
      try {
        // Publications queued before deletion leave discovery before acquiring storage.
        if (
          (await readAgentDeletionJournalStatusInWorker(
            state.agentId,
            { path: state.statePath, env: state.env },
            signal,
          )) !== "absent"
        ) {
          return;
        }
        if (hasWork()) {
          const priorityFiles = [...state.readingSessionFiles.keys()];
          const fullRefreshRequested = state.fullRefreshRequested && priorityFiles.length === 0;
          partialBatch = !fullRefreshRequested;
          if (fullRefreshRequested) {
            // Keep dirty publications explicit: discovery may leave them beyond its batch.
            for (const file of state.pendingSessionFiles.keys()) {
              if (!state.dirtySessionFiles.has(file)) {
                state.pendingSessionFiles.delete(file);
              }
            }
          } else {
            for (const file of priorityFiles.length
              ? priorityFiles
              : state.pendingSessionFiles.keys()) {
              if (usageCostRefreshDelay(state, monotonicNow(), file) > 0) {
                continue;
              }
              sessionFiles.push(file);
              state.pendingSessionFiles.delete(file);
              if (sessionFiles.length === USAGE_COST_REFRESH_BATCH_SIZE) {
                break;
              }
            }
          }
          // Caller selectors can differ from canonical keys; the worker matches repair facts.
          const rebuildRows = [...state.pendingRebuildRows.values()];
          if (fullRefreshRequested) {
            state.fullRefreshRequested = false;
          }
          state.runningSessionFiles = fullRefreshRequested ? "all" : new Set(sessionFiles);
          const missing: string[] = [];
          const result = await refreshCostUsageCacheForAgent({
            config: state.config,
            agentId: state.agentId,
            databasePath: state.databasePath,
            storePath: state.storePath,
            sessionFiles: fullRefreshRequested ? undefined : sessionFiles,
            background: true,
            maxFiles: USAGE_COST_REFRESH_BATCH_SIZE,
            onMissingTranscripts: (files) => {
              missing.push(...files.filter((file) => !state.pendingSessionFiles.has(file)));
              state.fullRefreshRequested = true;
            },
            onRemaining: (files) => {
              for (const { sessionFile, rollupId } of files) {
                state.pendingSessionFiles.set(sessionFile, null);
                if (state.pendingRebuildRows.has(rollupId)) {
                  state.pendingSessionFiles.set(rollupId, null);
                }
              }
            },
            rebuildRows,
            env: state.env,
            sessionActor: state.sessionActor,
          }).catch((error: unknown) => {
            if (!(error instanceof MissingUsageTranscriptsError)) {
              throw error;
            }
            if (partialBatch) {
              state.fullRefreshRequested = true;
            }
            for (const file of error.sessionFiles) {
              if (state.pendingSessionFiles.has(file)) {
                continue;
              }
              missing.push(file);
              state.readingSessionFiles.get(file)?.reject(error);
              state.readingSessionFiles.delete(file);
              state.dirtySessionFiles.delete(file);
              state.pendingRebuildRows.delete(file);
            }
          });
          if (signal?.aborted) {
            return;
          }
          if (missing.length > 0) {
            const error = new MissingUsageTranscriptsError(missing);
            for (const record of state.lossReaders) {
              record(error);
            }
          }
          if (result === "busy") {
            if (fullRefreshRequested) {
              state.fullRefreshRequested = true;
            } else {
              // Eligible retries reread latest data; newer publications cannot defer them again.
              for (const file of sessionFiles) {
                state.pendingSessionFiles.delete(file);
              }
              state.pendingSessionFiles = new Map([
                ...sessionFiles.map((file) => [file, null] as const),
                ...state.pendingSessionFiles,
              ]);
            }
            retryAt = monotonicNow() + busyRetryDelayMs;
            // Contention among many per-agent refreshes must degrade to polling, not a 20Hz spin.
            busyRetryDelayMs = Math.min(busyRetryDelayMs * 2, USAGE_COST_REFRESH_RETRY_MAX_MS);
            continue;
          }
          for (const row of rebuildRows) {
            if (
              (fullRefreshRequested || sessionFiles.includes(row.key)) &&
              !state.pendingSessionFiles.has(row.key) &&
              state.pendingRebuildRows.get(row.key) === row
            ) {
              state.pendingRebuildRows.delete(row.key);
            }
          }
          for (const file of sessionFiles) {
            // A publication during the scan needs another pass before this read is exact.
            if (!state.pendingSessionFiles.has(file)) {
              state.dirtySessionFiles.delete(file);
              state.readingSessionFiles.get(file)?.resolve();
              state.readingSessionFiles.delete(file);
            }
          }
          state.runningSessionFiles = new Set();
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
          // Discovery would select the same failing transcript again.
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
          for (const file of sessionFiles) {
            usageCostMemoryFailures.set(
              memoryFailureKey(state.databasePath, state, file),
              retryAfter,
            );
            state.pendingSessionFiles.delete(file);
            state.pendingRebuildRows.delete(file);
            state.dirtySessionFiles.delete(file);
            // Readers recheck committed totals and can return an incomplete report.
            state.readingSessionFiles.get(file)?.resolve();
            state.readingSessionFiles.delete(file);
          }
          state.runningSessionFiles = new Set();
          continue;
        }
        if (signal?.aborted || !partialBatch || recoveredPartialFailure) {
          state.error = error;
          return;
        }
        // Retry against the current inventory once; persistent failures wait
        // for the next publication instead of spinning.
        recoveredPartialFailure = true;
        state.fullRefreshRequested = true;
        for (const file of state.readingSessionFiles.keys()) {
          state.pendingSessionFiles.set(file, null);
        }
      }
    } while (hasWork());
  } finally {
    offActivity();
    for (const completion of state.readingSessionFiles.values()) {
      if (signal?.aborted) {
        completion.resolve();
        continue;
      }
      completion.reject(
        state.error ?? new Error("Usage refresh ended before the requested session was refreshed"),
      );
    }
    // Remove synchronously with completion; a late request must enqueue a new owner.
    refreshes.delete(state.queueKey);
    if (refreshes.size === 0) {
      usageCostRefreshes.delete(signal);
    }
  }
}
