import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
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
import { getDatabaseEngineInput } from "./database-engine/context.js";
import { formatErrorMessage } from "./errors.js";
import { LruCache } from "./lru-cache.js";
import {
  MissingUsageTranscriptsError,
  refreshCostUsageCacheForAgent,
  USAGE_COST_REFRESH_BATCH_SIZE,
} from "./session-cost-usage-aggregation.js";
import type { SessionCostUsageRollupRow } from "./session-cost-usage-cache.kernel.js";
import { isSessionCostUsageRefreshRunning } from "./session-cost-usage-cache.sqlite.js";
import { publishSessionCostUsageUpdated } from "./session-cost-usage-events.js";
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
  UsageCostWorkerOperation,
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

type UsageCostRefreshState = {
  agentId: string;
  config?: OpenClawConfig;
  databasePath: string;
  statePath: string;
  queueKey: string;
  env?: NodeJS.ProcessEnv;
  sessionActor?: SessionActorStorageBinding;
  fullRefreshRequested: false | "repair" | "discovery";
  publishRequested?: boolean;
  completion?: ReturnType<typeof runQueuedUsageCostRefresh>;
  lossReaders: Set<(files: string[]) => void>;
  pendingSessionFiles: Map<string, { firstAt: number; lastAt: number; applied: boolean } | null>;
  pendingRebuildRows: Map<string, SessionCostUsageRollupRow>;
  pendingForkRecount?: string[];
  storePath: string;
  dirtySessionFiles: Set<string>;
  requestedSessionFiles: Set<string>;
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
  staleFiles?: number;
  coalesce?: boolean | "applied";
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

function usageCostFileAdmission(
  databasePath: string,
  params: Pick<UsageCostRefreshRequest, "agentId" | "storePath">,
  now: number,
) {
  const scopeKey = memoryFailureKey(databasePath, params);
  const unreadable = readUnreadableUsageSources(scopeKey, now);
  const ready = (file: string) =>
    !unreadable.has(file) &&
    (usageCostMemoryFailures.peek(memoryFailureKey(databasePath, params, file)) ?? 0) <= now;
  return { scopeKey, unreadable, ready };
}

function hasUsageCostRepair(state: UsageCostRefreshState, file: string): boolean {
  return (
    state.fullRefreshRequested === "repair" ||
    state.runningSessionFiles === "all" ||
    state.requestedSessionFiles.has(file)
  );
}

async function flushPendingUsageCostRefresh(
  prepared: PreparedUsageCostWorker,
  record: (files: string[]) => void,
  sessionFiles?: string[],
  maxPublicationWaitMs = Infinity,
  outstanding?: Set<string>,
  publishing?: Set<string>,
): Promise<boolean> {
  const signal = prepared.reportSignal ?? getAsyncWorkSignal();
  signal?.throwIfAborted();
  if (maxPublicationWaitMs <= 0) {
    return false;
  }
  const key = prepared.location.databasePath;
  const watching: UsageCostRefreshState[] = [];
  const recordLoss = (files: string[]) => {
    record(sessionFiles ? files.filter((file) => sessionFiles.includes(file)) : files);
  };
  const pending: Promise<void>[] = [];
  for (const refreshes of usageCostRefreshes.values()) {
    const state = refreshes.get(key);
    if (!state) {
      continue;
    }
    const before = pending.length;
    const { ready } = usageCostFileAdmission(key, state, monotonicNow());
    for (const file of sessionFiles ?? state.dirtySessionFiles) {
      if (!ready(file)) {
        continue;
      }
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
      pending.push(completion.promise);
    }
    if (pending.length > before) {
      state.lossReaders.add(recordLoss);
      watching.push(state);
    }
    state.resume?.();
  }
  if (!pending.length) {
    return true;
  }
  try {
    const completed =
      (await waitForUsageCostPublication(Promise.all(pending), maxPublicationWaitMs, signal)) !==
      undefined;
    if (!completed && outstanding && sessionFiles) {
      outstanding.clear();
      for (const state of watching) {
        for (const file of sessionFiles) {
          if (!state.readingSessionFiles.has(file)) {
            continue;
          }
          if (hasUsageCostRepair(state, file)) {
            outstanding.add(file);
          } else {
            publishing?.add(file);
          }
        }
      }
    }
    return completed;
  } finally {
    for (const state of watching) {
      state.lossReaders.delete(recordLoss);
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
    await flushPendingUsageCostRefresh(prepared, losses.record);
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
    result = await runUsageReportAfterRefresh(prepared, params, run, losses);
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

export async function runUsageReportAfterRefresh<
  T extends Extract<UsageCostWorkerResult, { kind: "summary" | "sessions" }>,
>(
  prepared: PreparedUsageCostWorker,
  params: { config?: OpenClawConfig; agentId: string; publicationDeadline?: number },
  run: () => Promise<T>,
  { missing, record, handleMissing } = collectMissingTranscripts(),
): Promise<T> {
  const deadline = params.publicationDeadline ?? createUsageCostPublicationDeadline();
  const remaining = () => Math.max(0, deadline - monotonicNow());
  const request = (result: T) => {
    const wholeActor =
      result.kind === "summary" &&
      !result.staleSessionFiles.length &&
      (result.summary.cacheStatus?.staleFiles ?? 0) > 0;
    if (!wholeActor && !result.staleSessionFiles.length && !result.invalidRows.length) {
      return undefined;
    }
    return enqueueUsageCostCacheRefresh({
      config: params.config,
      agentId: params.agentId,
      storePath: prepared.location.storePath,
      sessionFiles: wholeActor ? undefined : result.staleSessionFiles,
      rebuildRows: result.invalidRows,
      ...(wholeActor ? { staleFiles: result.summary.cacheStatus?.staleFiles } : {}),
      databasePath: prepared.location.databasePath,
      env: prepared.location.env,
      sessionActor: prepared.sessionActor,
    });
  };
  const signal = prepared.reportSignal ?? getAsyncWorkSignal();
  const read = async () => {
    const result = await run();
    signal?.throwIfAborted();
    if (missing.size > 0) {
      result.staleSessionFiles = result.staleSessionFiles.filter((file) => !missing.has(file));
    }
    return result;
  };
  await flushPendingUsageCostRefresh(prepared, record, undefined, remaining());
  const first = await read();
  const refresh = request(first);
  if (!refresh) {
    return first;
  }
  if (first.staleSessionFiles.length) {
    await flushPendingUsageCostRefresh(prepared, record, first.staleSessionFiles, remaining());
  } else if (params.publicationDeadline !== undefined && refresh.completion) {
    refresh.lossReaders.add(record);
    try {
      const failure = await waitForUsageCostPublication(refresh.completion, remaining(), signal);
      if (failure) {
        handleMissing(failure.error);
      }
    } finally {
      refresh.lossReaders.delete(record);
    }
  } else {
    return first;
  }
  const second = await read();
  request(second);
  return second;
}

type UsageProjectionRefresh = {
  losses: ReturnType<typeof collectMissingTranscripts>;
  admitted: Set<string>;
  requestRefresh?: boolean;
};

async function readUsageProjection(
  prepared: PreparedUsageCostWorker,
  deadline: number | undefined,
  operation: Extract<UsageCostWorkerOperation, { kind: "sessions" | "overview" | "overview-sql" }>,
  { losses, admitted, requestRefresh }: UsageProjectionRefresh,
) {
  const result = await runUsageCostWorker(prepared, operation);
  if (result.kind === "sessions" && admitted.size) {
    const stale = new Set(result.staleSessionFiles);
    for (const file of admitted) {
      if (!stale.has(file)) {
        admitted.delete(file);
      }
    }
  }
  if (
    deadline === undefined ||
    prepared.memory ||
    getDatabaseEngineInput("agent") ||
    monotonicNow() >= deadline ||
    !("staleSessionFiles" in result)
  ) {
    return result;
  }
  const candidates =
    result.kind === "overview-sql"
      ? result.report.pricingFiles
      : requestRefresh === false && result.kind === "sessions"
        ? (result.pricingFiles ?? [])
        : result.staleSessionFiles;
  const sessionFiles = candidates.filter(
    (file) => !losses.missing.has(file) && parseSqliteSessionFileMarker(file),
  );
  if (!sessionFiles.length) {
    return result;
  }
  const refresh = enqueueUsageCostCacheRefresh(
    {
      ...prepared.location,
      config: prepared.config,
      sessionFiles,
      rebuildRows:
        "invalidRows" in result
          ? result.invalidRows.filter((row) => !losses.missing.has(row.key))
          : [],
    },
    admitted,
  );
  if (!refresh) {
    return result;
  }
  const refused = sessionFiles.some((file) => !admitted.has(file));
  const waiting = sessionFiles.filter((file) => admitted.has(file));
  let failed = false;
  let completed = false;
  try {
    completed = await flushPendingUsageCostRefresh(
      prepared,
      losses.record,
      sessionFiles,
      deadline - monotonicNow(),
      admitted,
    );
  } catch (error) {
    (prepared.reportSignal ?? getAsyncWorkSignal())?.throwIfAborted();
    if (isAbortError(error)) {
      throw error;
    }
    failed = true;
  }
  if (completed || failed) {
    admitted.clear();
  } else {
    for (const file of losses.missing) {
      admitted.delete(file);
    }
  }
  if (!failed && waiting.some((file) => !admitted.has(file) && !losses.missing.has(file))) {
    return runUsageCostWorker(prepared, operation);
  }
  const degraded = failed || sessionFiles.some((file) => losses.missing.has(file));
  const attempted = new Set(sessionFiles);
  result.staleSessionFiles = result.staleSessionFiles.filter((file) => !attempted.has(file));
  if ("invalidRows" in result) {
    result.invalidRows = result.invalidRows.filter((row) => !attempted.has(row.key));
  }
  if (result.kind === "overview-sql" && (degraded || refused)) {
    result.report.pricingFailed = true;
  }
  if ("cacheStatus" in result) {
    result.cacheStatus.pendingFiles = admitted.size;
    result.cacheStatus.status = admitted.size ? "refreshing" : "partial";
  }
  return result;
}

function finishUsageProjection(
  prepared: PreparedUsageCostWorker,
  result: Extract<UsageCostWorkerResult, { kind: "sessions" | "overview" }>,
  { losses: { missing }, admitted, requestRefresh }: UsageProjectionRefresh,
) {
  if (missing.size || admitted.size) {
    for (const file of missing) {
      admitted.delete(file);
    }
    result.staleSessionFiles = result.staleSessionFiles.filter(
      (file) => !missing.has(file) && !admitted.has(file),
    );
    result.invalidRows = result.invalidRows.filter(
      (row) => !missing.has(row.key) && !admitted.has(row.key),
    );
  }
  const { cacheStatus, staleSessionFiles, invalidRows } = result;
  const needsRefresh =
    requestRefresh !== false && (staleSessionFiles.length > 0 || invalidRows.length > 0);
  if (needsRefresh) {
    enqueueUsageCostCacheRefresh(
      {
        ...prepared.location,
        config: prepared.config,
        sessionFiles: staleSessionFiles,
        rebuildRows: invalidRows,
        sessionActor: prepared.sessionActor,
      },
      admitted,
    );
  }
  if (admitted.size || missing.size || needsRefresh) {
    cacheStatus.pendingFiles = admitted.size;
    cacheStatus.status = admitted.size > 0 ? "refreshing" : "partial";
  }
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
  const deadline = params.maxPublicationWaitMs
    ? monotonicDeadlineAfter(params.maxPublicationWaitMs)
    : undefined;
  const refresh = {
    losses: collectMissingTranscripts(),
    admitted: new Set<string>(),
    requestRefresh: params.requestRefresh,
  };
  const publishing = new Set<string>();
  await flushPendingUsageCostRefresh(
    prepared,
    refresh.losses.record,
    params.sessions.map((session) => session.sessionFile),
    params.maxPublicationWaitMs,
    refresh.admitted,
    publishing,
  );
  const pricingFingerprint = await resolveUsageCostPricingFingerprint(
    prepared.config,
    prepared.agentDir,
  );
  const result = await readUsageProjection(
    prepared,
    deadline,
    {
      kind: "sessions",
      useAppliedUsage: params.maxPublicationWaitMs !== undefined,
      pricingFingerprint,
      sessions: params.sessions,
      startMs: params.startMs,
      endMs: params.endMs,
      includeUntimestamped: params.includeUntimestamped,
      reportBudgetBytes: params.reportBudgetBytes,
      dayBucket: resolveUsageCostWorkerDayBucket(params.dayBucket),
    },
    refresh,
  );
  if (result.kind !== "sessions") {
    throw new Error("Usage worker returned an invalid session summary");
  }
  if (publishing.size) {
    result.staleSessionFiles = result.staleSessionFiles.filter((file) => !publishing.has(file));
  }
  finishUsageProjection(prepared, result, refresh);
  if (
    params.requestRefresh === false &&
    !refresh.losses.missing.size &&
    result.staleSessionFiles.length > 0 &&
    (prepared.memory
      ? isSessionActorUsageRefreshRunning(prepared.memory)
      : await isSessionCostUsageRefreshRunning(params.agentId, prepared.location.databasePath))
  ) {
    result.cacheStatus.status = "refreshing";
  }
  if (result.cacheStatus.status === "refreshing") {
    for (const [index, summary] of result.summaries.entries()) {
      if (
        summary?.staleSince !== undefined &&
        (!refresh.admitted.size || refresh.admitted.has(params.sessions[index]!.sessionFile))
      ) {
        summary.refreshing = true;
      }
    }
  }
  return result;
}

export async function loadSessionUsageOverviewFromCache(params: {
  families: UsageCostWorkerSession[][];
  publicationDeadline?: number;
  useAppliedUsage?: boolean;
  summedAdmissions?: ReadonlySet<string>;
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
        {
          ...params,
          sessions,
          maxPublicationWaitMs:
            params.publicationDeadline === undefined
              ? USAGE_REPORT_REFRESH_WAIT_MS
              : Math.max(0, params.publicationDeadline - monotonicNow()),
        },
        prepared,
      ),
    );
  }
  const pricingFingerprint = await resolveUsageCostPricingFingerprint(
    prepared.config,
    prepared.agentDir,
  );
  const families = compactUsageOverviewFamilies(params.families);
  const refresh = { losses: collectMissingTranscripts(), admitted: new Set<string>() };
  const result = await readUsageProjection(
    prepared,
    params.publicationDeadline,
    {
      kind: "overview",
      useAppliedUsage: params.useAppliedUsage,
      pricingFingerprint,
      ...families,
      startMs: params.startMs,
      endMs: params.endMs,
      includeUntimestamped: params.includeUntimestamped,
      dayBucket: resolveUsageCostWorkerDayBucket(params.dayBucket),
    },
    refresh,
  );
  if (result.kind !== "overview") {
    throw new Error("Usage worker returned an invalid overview");
  }
  if (!params.summedAdmissions) {
    finishUsageProjection(prepared, result, refresh);
  }
  const { batch, computing: incompleteInstances, ...status } = result;
  const admitted = params.summedAdmissions ?? refresh.admitted;
  const refreshing = admitted.size > 0 && new Uint8Array(params.families.length);
  let instance = 0;
  const computing = params.families.map((family, row) => {
    let incomplete = false;
    for (const { sessionFile } of family) {
      const missing = incompleteInstances[instance++];
      if (refreshing) {
        if (!admitted.has(sessionFile)) {
          continue;
        }
        refreshing[row] = 1;
      }
      incomplete ||= missing === true;
    }
    return incomplete;
  });
  return { ...status, computing, usage: { kind: "packed", batch, refreshing } };
}

export type UsageOverviewSqlLoad =
  | Extract<UsageCostWorkerResult, { kind: "overview-sql"; refusal: unknown }>
  | (Extract<UsageCostWorkerResult, { kind: "overview-sql"; report: unknown }> & {
      queued: number;
      admitted: ReadonlySet<string>;
    });

export async function loadUsageOverviewSqlFromCache(params: {
  publicationDeadline?: number;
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
  const admitted = new Set<string>();
  const losses = collectMissingTranscripts();
  const result = await readUsageProjection(
    prepared,
    params.publicationDeadline ?? createUsageCostPublicationDeadline(),
    {
      kind: "overview-sql",
      pricingFingerprint: await resolveUsageCostPricingFingerprint(
        prepared.config,
        prepared.agentDir,
      ),
      startMs: params.startMs,
      endMs: params.endMs,
      dayBucket: resolveUsageCostWorkerDayBucket(params.dayBucket),
      grouping: params.grouping,
      page: params.page,
      ...(params.viewer ? { viewer: params.viewer } : {}),
      ...(params.creatorKeys ? { creatorKeys: params.creatorKeys } : {}),
      ...(params.includeUntimestamped ? { includeUntimestamped: true } : {}),
    },
    { losses, admitted },
  );
  if (result.kind !== "overview-sql") {
    throw new Error("Usage worker returned an invalid overview");
  }
  if ("refusal" in result) {
    return result;
  }
  const { report } = result;
  if (losses.missing.size) {
    report.pricingFailed = true;
    result.staleSessionFiles = result.staleSessionFiles.filter((file) => !losses.missing.has(file));
    for (const file of losses.missing) {
      admitted.delete(file);
    }
  }
  if (result.staleSessionFiles.length > 0) {
    enqueueUsageCostCacheRefresh(
      {
        ...prepared.location,
        config: params.config,
        sessionFiles: result.staleSessionFiles.filter((file) => !admitted.has(file)),
      },
      admitted,
    );
    if (result.staleSessionFiles.some((file) => !admitted.has(file))) {
      report.pricingFailed = true;
      result.staleSessionFiles = result.staleSessionFiles.filter((file) => admitted.has(file));
    }
  }
  report.pricingFiles = report.pricingFiles.filter((file) => admitted.has(file));
  return { ...result, queued: admitted.size, admitted };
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
  admitted?: Set<string>,
): UsageCostRefreshState | undefined {
  const scopeSignal = getAsyncWorkSignal();
  if (scopeSignal?.aborted) {
    return undefined;
  }
  const databasePath = resolveUsageCostRefreshDatabasePath(params);
  const now = monotonicNow();
  const { scopeKey, unreadable, ready } = usageCostFileAdmission(databasePath, params, now);
  if (
    (usageCostMemoryFailures.peek(scopeKey) ?? 0) > now ||
    (!params.sessionFiles && (usageCostMemoryFailures.peek(`${scopeKey}:discovery`) ?? 0) > now)
  ) {
    return undefined;
  }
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
    mergeUsageCostRefreshRequest(existing, request, admitted);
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
    pendingRebuildRows: new Map(),
    storePath: params.storePath,
    dirtySessionFiles: new Set(),
    requestedSessionFiles: new Set(),
    readingSessionFiles: new Map(),
    lossReaders: new Set(),
    runningSessionFiles: new Set(),
    agentBusy: false,
    idleAt: monotonicNow(),
  };
  mergeUsageCostRefreshRequest(state, request, admitted);
  usageCostRefreshes.set(scopeSignal, refreshes);
  refreshes.set(queueKey, state);
  state.completion = trackAsyncWork(() => runQueuedUsageCostRefresh(state, refreshes, scopeSignal));
  return state;
}

function mergeUsageCostRefreshRequest(
  state: UsageCostRefreshState,
  params: UsageCostRefreshRequest,
  admitted?: Set<string>,
): void {
  state.config = params.config ?? state.config;
  state.agentId = params.agentId;
  state.storePath = params.storePath;
  for (const row of params.rebuildRows ?? []) {
    state.pendingRebuildRows.set(row.key, row);
    state.requestedSessionFiles.add(row.key);
    state.pendingSessionFiles.set(row.key, null);
  }
  if (!params.sessionFiles) {
    state.fullRefreshRequested = "repair";
    state.publishRequested ||= params.publish === true;
    return;
  }
  const now = monotonicNow();
  for (const sessionFile of params.sessionFiles) {
    const pending = state.pendingSessionFiles.get(sessionFile);
    const alreadyDirty =
      pending === undefined &&
      (state.dirtySessionFiles.has(sessionFile) ||
        (state.runningSessionFiles !== "all" && state.runningSessionFiles.has(sessionFile)));
    if (params.coalesce) {
      state.dirtySessionFiles.add(sessionFile);
    }
    if (
      !params.coalesce ||
      (params.coalesce === true && parseSqliteSessionFileMarker(sessionFile))
    ) {
      state.requestedSessionFiles.add(sessionFile);
    }
    if (admitted && hasUsageCostRepair(state, sessionFile)) {
      admitted.add(sessionFile);
    }
    state.pendingSessionFiles.set(
      sessionFile,
      params.coalesce && pending !== null
        ? {
            firstAt: pending?.firstAt ?? now,
            lastAt: now,
            applied: params.coalesce === "applied" && !alreadyDirty && pending?.applied !== false,
          }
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
): Promise<{ error: unknown } | void> {
  let busyRetryDelayMs = USAGE_COST_REFRESH_RETRY_MIN_MS;
  let retryAt = 0;
  let recoveredPartialFailure = false;
  let refreshError: unknown;
  const hasWork = () =>
    state.fullRefreshRequested ||
    state.pendingSessionFiles.size > 0 ||
    state.readingSessionFiles.size > 0;
  const hasReader = () => state.readingSessionFiles.size > 0 && state.lossReaders.size > 0;
  const holdFile = (file: string) => {
    state.pendingSessionFiles.delete(file);
    state.pendingRebuildRows.delete(file);
    state.requestedSessionFiles.delete(file);
    state.dirtySessionFiles.delete(file);
    state.readingSessionFiles.get(file)?.resolve();
    state.readingSessionFiles.delete(file);
  };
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
      if (
        !state.fullRefreshRequested &&
        !state.sessionActor &&
        !state.readingSessionFiles.size &&
        !getDatabaseEngineInput("agent")
      ) {
        const now = monotonicNow();
        let notify = false;
        for (const [file, pending] of state.pendingSessionFiles) {
          if (
            pending?.applied &&
            usageCostRefreshDelay(state, now, file) === 0 &&
            parseSqliteSessionFileMarker(file)
          ) {
            state.pendingSessionFiles.delete(file);
            state.dirtySessionFiles.delete(file);
            notify = true;
          }
        }
        if (notify) {
          publishSessionCostUsageUpdated(normalizeAgentId(state.agentId));
          continue;
        }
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
      let partialBatch = false;
      const sessionFiles: string[] = [];
      try {
        if (signal?.aborted) {
          return;
        }
        if (
          (await readAgentDeletionJournalStatusInWorker(
            state.agentId,
            { path: state.statePath, env: state.env },
            signal,
          )) !== "absent"
        ) {
          return;
        }
        if (!release && !state.sessionActor && !hasReader()) {
          continue;
        }
        if (usageCostRefreshDelay(state, monotonicNow()) === 0) {
          const priorityFiles = [...state.readingSessionFiles.keys()];
          const fullRefreshRequested = priorityFiles.length === 0 && state.fullRefreshRequested;
          partialBatch = !fullRefreshRequested;
          if (fullRefreshRequested) {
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
          const rebuildRows = [...state.pendingRebuildRows.values()];
          const publish = fullRefreshRequested && state.publishRequested === true;
          if (fullRefreshRequested) {
            state.fullRefreshRequested = false;
            state.publishRequested = false;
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
              state.fullRefreshRequested ||= "discovery";
            },
            onUnreadableTranscripts: (files) => {
              rememberUnreadableUsageSources(state, files);
              missing.push(...files);
              files.forEach(holdFile);
            },
            onRemaining: (files) => {
              for (const { sessionFile, rollupId } of files) {
                state.requestedSessionFiles.add(sessionFile);
                state.pendingSessionFiles.set(sessionFile, null);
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
            if (partialBatch) {
              state.fullRefreshRequested ||= "discovery";
            }
            for (const file of error.sessionFiles) {
              if (state.pendingSessionFiles.has(file)) {
                continue;
              }
              missing.push(file);
              state.readingSessionFiles.get(file)?.resolve();
              state.readingSessionFiles.delete(file);
              state.dirtySessionFiles.delete(file);
              state.pendingRebuildRows.delete(file);
            }
          });
          if (signal?.aborted) {
            return;
          }
          if (missing.length > 0) {
            for (const record of state.lossReaders) {
              record(missing);
            }
          }
          state.runningSessionFiles = new Set();
          if (result === "busy") {
            if (fullRefreshRequested) {
              state.fullRefreshRequested ||= fullRefreshRequested;
              state.publishRequested ||= publish;
            } else {
              for (const file of sessionFiles) {
                state.pendingSessionFiles.delete(file);
              }
              state.pendingSessionFiles = new Map([
                ...sessionFiles.map((file) => [file, null] as const),
                ...state.pendingSessionFiles,
              ]);
            }
            retryAt = monotonicNow() + busyRetryDelayMs;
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
          if (fullRefreshRequested) {
            for (const file of state.requestedSessionFiles) {
              if (!state.pendingSessionFiles.has(file) && !state.readingSessionFiles.has(file)) {
                state.requestedSessionFiles.delete(file);
              }
            }
          }
          for (const file of sessionFiles) {
            if (!state.pendingSessionFiles.has(file)) {
              state.requestedSessionFiles.delete(file);
              state.dirtySessionFiles.delete(file);
              state.readingSessionFiles.get(file)?.resolve();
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
          for (const file of sessionFiles) {
            usageCostMemoryFailures.set(
              memoryFailureKey(state.databasePath, state, file),
              retryAfter,
            );
            holdFile(file);
          }
          state.runningSessionFiles = new Set();
          continue;
        }
        if (signal?.aborted || !partialBatch || recoveredPartialFailure) {
          refreshError = error;
          return { error };
        }
        recoveredPartialFailure = true;
        state.fullRefreshRequested = "repair";
        for (const file of state.readingSessionFiles.keys()) {
          state.pendingSessionFiles.set(file, null);
        }
      } finally {
        release?.();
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
        refreshError ?? new Error("Usage refresh ended before the requested session was refreshed"),
      );
    }
    refreshes.delete(state.queueKey);
    if (refreshes.size === 0) {
      usageCostRefreshes.delete(signal);
    }
  }
}
