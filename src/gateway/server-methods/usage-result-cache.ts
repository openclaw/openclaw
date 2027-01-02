import { expectDefined } from "@openclaw/normalization-core";
import { racePromiseWithAbortSignal } from "../../../packages/retry/src/index.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  getSessionCostUsageUpdatedAt,
  onSessionCostUsagePublished,
} from "../../infra/session-cost-usage-events.js";
import type { UsageOverviewSqlIncremental } from "../../infra/session-cost-usage-overview-creators.worker.js";
import type { UsageCostRefreshRequest } from "../../infra/session-cost-usage-refresh.types.js";
import {
  addCostUsageTotals,
  createEmptyCostUsageTotals,
} from "../../infra/session-cost-usage-totals.js";
import {
  loadCostUsageSummaryFromCache,
  type CostUsageSummary,
  type CostUsageTotals,
  type UsageCacheStatus,
  type UsageDailyBucket,
} from "../../infra/session-cost-usage.js";
import { getActiveRemoteModelCatalog } from "../../model-catalog/remote-overlay.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import {
  readSessionRowChangeRevision,
  readWithSessionStoreTopology,
  sessionChangeScopeAffectsStoredRows,
  sessionChanges,
} from "../../sessions/session-row-changes.js";
import {
  onInternalSessionTranscriptUpdate,
  readSessionTranscriptUpdateVersion,
} from "../../sessions/transcript-events.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type {
  SessionUsageCreator,
  SessionUsageEntry,
  SessionsUsageAggregates,
  SessionsUsageOverview,
  SessionsUsageResult,
  UsageFilterOptionCounts,
} from "../../shared/usage-types.js";
import {
  readUserProfileAliasRevision,
  readUserProfileVersion,
} from "../../state/user-profile-events.js";
import { listGatewayAgentsBasic } from "../agent-list.js";
import { readGatewayAccessRevision } from "../gateway-access-revision.js";
import {
  loadUsageResultCached,
  readRetainedUsageResult,
  type UsageCacheEntry,
} from "./usage-cache.js";
import type { UsageOverviewUsage } from "./usage-overview-report.js";
import {
  mergeUsageCacheStatus,
  runUsageAgentTasks,
  runWithUsageRequestBudget,
  type UsageRequestBudget,
} from "./usage-session-loading.js";
import type { UsageSessionSelection, UsageGroupingMode } from "./usage-session-selection.js";

export type UsageOverviewSqlSummary = {
  creatorModelUsage?: SessionsUsageOverview["creatorModelUsage"];
  usage: Array<NonNullable<SessionUsageEntry["usage"]>>;
  attribution: SessionsUsageAggregates;
  population: number;
  tableTotals: { tokens: number; cost: number; errors: number };
  durationMs: number;
  durationCount: number;
  filterOptionCounts: UsageFilterOptionCounts;
  creatorOptions: Array<SessionUsageCreator & { sessionCount: number }>;
  cachedFiles: number;
  pending: number;
  queued: number;
  refreshedAt: number;
  pageKeys: string[];
  matched?: Pick<
    UsageOverviewSqlSummary,
    "usage" | "attribution" | "population" | "tableTotals" | "durationMs" | "durationCount"
  >;
};

const costUsageCache = new Map<string, UsageCacheEntry<CostUsageSummary>>();
export type SessionsUsageSnapshot = Pick<
  SessionsUsageResult,
  "updatedAt" | "sessions" | "cacheStatus" | "partial"
> & {
  scopedCreatorKey?: string;
  sources: UsageSessionSelection[];
  overviewUsage?: UsageOverviewUsage;
  summed?: UsageOverviewSqlSummary;
  sessionRevision: number;
  changeKeys: ReadonlySet<string> | "any";
};
type SessionsUsageCacheValue = SessionsUsageSnapshot & {
  changeRevision: number;
  accessRevision: number;
  readRevision: string;
};
const USAGE_CHANGE_LOG_MAX = 4096;
const ACTIVITY_INCREMENTAL_BASELINES_MAX = 16;
const MAX_HOST_DIRTY_SESSIONS = 256;
type ActivityIncrementalLogEntry = {
  revision: number;
  agentId?: string;
  all?: true;
  sessionKey?: string;
  sessionId?: string;
  sessionIds?: readonly string[];
};
const usageSessionChanges = resolveGlobalSingleton(
  Symbol.for("openclaw.usageSessionChanges"),
  (): {
    revision: number;
    floor: number;
    log: Array<{ revision: number; key?: string }>;
    incrementalRevision: number;
    incrementalFloor: number;
    incrementalLog: ActivityIncrementalLogEntry[];
    incrementalBaselines: Map<string, { epoch: string; revision: number }>;
    stop?: () => void;
    stopTranscript?: () => void;
    stopUsage?: () => void;
    snapshots: Map<string, UsageCacheEntry<SessionsUsageCacheValue>>;
  } => ({
    revision: 0,
    floor: 0,
    log: [],
    incrementalRevision: 0,
    incrementalFloor: 0,
    incrementalLog: [],
    incrementalBaselines: new Map(),
    snapshots: new Map(),
  }),
  (changes) => {
    changes.stop?.();
    changes.stop = undefined;
    changes.stopTranscript?.();
    changes.stopTranscript = undefined;
    changes.stopUsage?.();
    changes.stopUsage = undefined;
    changes.snapshots.clear();
    changes.log.length = 0;
    changes.floor = changes.revision;
    changes.incrementalLog.length = 0;
    changes.incrementalFloor = changes.incrementalRevision;
    changes.incrementalBaselines.clear();
  },
  "close-and-restart",
);
const sessionsUsageCache = usageSessionChanges.snapshots;

type SharedUsageRead<T> = {
  configRef: object;
  access: string;
  controller: AbortController;
  promise: Promise<T>;
  settled: boolean;
  waiters: number;
};
const sharedSessionsUsageReads = new Map<string, SharedUsageRead<SessionsUsageCacheValue>>();

async function joinSharedUsageRead<T>(params: {
  reads: Map<string, SharedUsageRead<T>>;
  key: string;
  configRef: object;
  access: string;
  load: (signal: AbortSignal) => Promise<T>;
}): Promise<T> {
  const { reads, key } = params;
  const signal = getAsyncWorkSignal();
  signal?.throwIfAborted();
  const current = reads.get(key);
  const read =
    current &&
    current.configRef === params.configRef &&
    current.access === params.access &&
    !current.controller.signal.aborted
      ? current
      : startSharedUsageRead(params);
  read.waiters += 1;
  let joined = true;
  const leave = () => {
    if (!joined) {
      return;
    }
    joined = false;
    read.waiters -= 1;
    if (read.waiters === 0) {
      if (reads.get(key) === read) {
        reads.delete(key);
      }
      if (!read.settled) {
        read.controller.abort(signal?.reason);
      }
    }
  };
  signal?.addEventListener("abort", leave, { once: true });
  try {
    return signal
      ? await racePromiseWithAbortSignal(
          () => read.promise,
          signal,
          (aborted) => aborted.reason,
        )
      : await read.promise;
  } finally {
    signal?.removeEventListener("abort", leave);
    leave();
  }
}

function startSharedUsageRead<T>(params: {
  reads: Map<string, SharedUsageRead<T>>;
  key: string;
  configRef: object;
  access: string;
  load: (signal: AbortSignal) => Promise<T>;
}): SharedUsageRead<T> {
  const controller = new AbortController();
  const read: SharedUsageRead<T> = {
    configRef: params.configRef,
    access: params.access,
    controller,
    settled: false,
    waiters: 0,
    promise: params.load(controller.signal).finally(() => {
      read.settled = true;
      if (params.reads.get(params.key) === read) {
        params.reads.delete(params.key);
      }
    }),
  };
  read.promise.catch(() => undefined);
  params.reads.set(params.key, read);
  return read;
}

function pushActivityIncrementalChange(entry: Omit<ActivityIncrementalLogEntry, "revision">): void {
  const changes = usageSessionChanges;
  changes.incrementalRevision += 1;
  changes.incrementalLog.push({ revision: changes.incrementalRevision, ...entry });
  if (changes.incrementalLog.length > USAGE_CHANGE_LOG_MAX) {
    changes.incrementalFloor = changes.incrementalLog.shift()!.revision;
  }
}

function trackUsageSessionChanges(): number {
  usageSessionChanges.stop ??= sessionChanges.subscribeFacts((change) => {
    if (!sessionChangeScopeAffectsStoredRows(change)) {
      return;
    }
    const changes = usageSessionChanges;
    changes.revision += 1;
    changes.log.push({
      revision: changes.revision,
      ...("all" in change ? {} : { key: change.sessionKey }),
    });
    if (changes.log.length > USAGE_CHANGE_LOG_MAX) {
      changes.floor = changes.log.shift()!.revision;
    }
    if ("all" in change) {
      const agentId =
        typeof change.scope === "object" && change.scope.agentId
          ? normalizeAgentId(change.scope.agentId)
          : undefined;
      pushActivityIncrementalChange({ all: true, ...(agentId ? { agentId } : {}) });
    } else {
      const agentId = change.agentId ? normalizeAgentId(change.agentId) : undefined;
      const fullReset =
        change.facts?.kind === "removed" ||
        change.facts?.kind === "replacement" ||
        change.facts?.kind === "member";
      const sessionId =
        change.runtimeSession?.sessionId ??
        (change.facts && "sessionId" in change.facts ? change.facts.sessionId : undefined);
      pushActivityIncrementalChange(
        fullReset
          ? { all: true, ...(agentId ? { agentId } : {}) }
          : {
              ...(agentId ? { agentId } : {}),
              sessionKey: change.sessionKey,
              ...(sessionId ? { sessionId } : {}),
            },
      );
    }
  });
  usageSessionChanges.stopTranscript ??= onInternalSessionTranscriptUpdate((update) => {
    const rawAgent = update.target?.agentId ?? update.agentId;
    const agentId = rawAgent ? normalizeAgentId(rawAgent) : undefined;
    const sessionId = update.target?.sessionId ?? update.sessionId;
    const sessionKey = update.target?.sessionKey ?? update.sessionKey;
    if (!sessionId && !sessionKey) {
      pushActivityIncrementalChange({ all: true, ...(agentId ? { agentId } : {}) });
    } else {
      pushActivityIncrementalChange({
        ...(agentId ? { agentId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(sessionKey ? { sessionKey } : {}),
      });
    }
  });
  usageSessionChanges.stopUsage ??= onSessionCostUsagePublished((event) => {
    const agentId = normalizeAgentId(event.agentId);
    if (event.sessionIds?.length) {
      pushActivityIncrementalChange({ agentId, sessionIds: event.sessionIds });
    } else {
      pushActivityIncrementalChange({ agentId, all: true });
    }
  });
  return usageSessionChanges.revision;
}

export function prepareActivitySqlIncremental(params: {
  config: OpenClawConfig;
  agentId: string;
  scopeKey: string;
  restricted?: boolean;
}): UsageOverviewSqlIncremental {
  trackUsageSessionChanges();
  const changes = usageSessionChanges;
  const toRevision = changes.incrementalRevision;
  const accessPart = params.restricted ? readGatewayAccessRevision() : 0;
  const epoch = `${readUserProfileVersion()}:${readUserProfileAliasRevision()}:${accessPart}:${getActiveRemoteModelCatalog(params.config)?.revision ?? ""}`;
  const baseline = changes.incrementalBaselines.get(params.scopeKey);
  if (!baseline || baseline.epoch !== epoch || baseline.revision < changes.incrementalFloor) {
    return { epoch, toRevision };
  }
  const normalizedAgent = normalizeAgentId(params.agentId);
  const dirtySessionIds = new Set<string>();
  const dirtySessionKeys = new Set<string>();
  for (let i = changes.incrementalLog.length - 1; i >= 0; i -= 1) {
    const entry = changes.incrementalLog[i]!;
    if (entry.revision <= baseline.revision) {
      break;
    }
    if (entry.revision > toRevision) {
      continue;
    }
    if (entry.agentId !== undefined && entry.agentId !== normalizedAgent) {
      continue;
    }
    if (entry.all) {
      return { epoch, toRevision };
    }
    if (entry.sessionId) {
      dirtySessionIds.add(entry.sessionId);
    }
    if (entry.sessionKey) {
      dirtySessionKeys.add(entry.sessionKey);
    }
    if (entry.sessionIds) {
      for (const id of entry.sessionIds) {
        dirtySessionIds.add(id);
      }
    }
    if (
      dirtySessionIds.size > MAX_HOST_DIRTY_SESSIONS ||
      dirtySessionKeys.size > MAX_HOST_DIRTY_SESSIONS
    ) {
      return { epoch, toRevision };
    }
  }
  return {
    epoch,
    fromRevision: baseline.revision,
    toRevision,
    dirtySessionIds: [...dirtySessionIds],
    dirtySessionKeys: [...dirtySessionKeys],
  };
}

export function commitActivitySqlIncremental(params: {
  scopeKey: string;
  epoch: string;
  toRevision: number;
}): void {
  const baselines = usageSessionChanges.incrementalBaselines;
  const existing = baselines.get(params.scopeKey);
  if (existing && existing.epoch === params.epoch && existing.revision > params.toRevision) {
    return;
  }
  baselines.delete(params.scopeKey);
  if (baselines.size >= ACTIVITY_INCREMENTAL_BASELINES_MAX) {
    const oldest = baselines.keys().next().value;
    if (oldest !== undefined) {
      baselines.delete(oldest);
    }
  }
  baselines.set(params.scopeKey, { epoch: params.epoch, revision: params.toRevision });
}

function sessionsChangedSince(revision: number, keys: ReadonlySet<string> | "any"): boolean {
  const { floor, log } = usageSessionChanges;
  if (revision < floor) {
    return true;
  }
  for (let index = log.length - 1; index >= 0 && log[index]!.revision > revision; index -= 1) {
    const { key } = log[index]!;
    if (key === undefined || keys === "any" || keys.has(key)) {
      return true;
    }
  }
  return false;
}

function usageDayBucketCacheKey(dayBucket: UsageDailyBucket | undefined): string {
  return dayBucket
    ? dayBucket.mode === "time-zone"
      ? JSON.stringify([
          dayBucket.timeZone,
          dayBucket.civilDays?.from,
          dayBucket.civilDays?.through,
        ])
      : `utc-offset:${dayBucket.utcOffsetMinutes}`
    : "gateway";
}

type SessionsUsageCacheKeyParams = {
  configRef: OpenClawConfig;
  visibilityIdentity?: string;
  creatorKey?: string;
  agentId?: string;
  agentScope?: "all";
  startMs: number;
  endMs: number;
  includeUntimestamped?: boolean;
  dayBucket?: UsageDailyBucket;
  groupingMode: UsageGroupingMode;
  specificKey: string | null;
  includeContextWeight: boolean;
  projection: "overview" | "detail" | "activity";
  includeAllContext: boolean;
  summedPage?: string;
  page?: { offset: number; limit: number };
};

function sessionsUsageCacheKey(params: SessionsUsageCacheKeyParams): string {
  return JSON.stringify([
    params.agentScope === "all" ? "all" : `agent:${params.agentId}`,
    params.startMs,
    params.endMs,
    params.includeUntimestamped === true,
    usageDayBucketCacheKey(params.dayBucket),
    params.groupingMode,
    params.specificKey,
    params.includeContextWeight,
    params.projection === "activity" ? undefined : params.creatorKey,
    params.projection,
    params.includeAllContext,
    params.summedPage,
    params.page?.offset,
    params.page?.limit,
    ...(params.visibilityIdentity ? [params.visibilityIdentity] : []),
  ]);
}

export async function loadSessionsUsageSnapshotCached(
  params: SessionsUsageCacheKeyParams & {
    shareRead: boolean;
    load: (
      budget?: UsageRequestBudget,
      beginStoreRead?: () => void,
    ) => Promise<SessionsUsageSnapshot>;
  },
): Promise<SessionsUsageSnapshot> {
  const readRevision = () =>
    `${readUserProfileVersion()}:${getSessionCostUsageUpdatedAt()}:${readSessionTranscriptUpdateVersion()}:${getActiveRemoteModelCatalog(params.configRef)?.revision ?? ""}${params.visibilityIdentity ? `:${readUserProfileAliasRevision()}` : ""}`;
  const revision = readRevision();
  const cacheKey = sessionsUsageCacheKey(params);
  const loadOnce = async (budget?: UsageRequestBudget): Promise<SessionsUsageCacheValue> => {
    let changeRevision = trackUsageSessionChanges();
    const accessRevision = readGatewayAccessRevision();
    const startRevision = readRevision();
    const snapshot = await params.load(budget, () => {
      changeRevision = trackUsageSessionChanges();
    });
    return {
      ...snapshot,
      changeRevision,
      accessRevision,
      readRevision: startRevision,
    };
  };
  return await loadUsageResultCached({
    cache: sessionsUsageCache,
    maxEntries: 8,
    shareInFlight: false,
    cacheKey,
    configRef: params.configRef,
    revision,
    revisionOnly: true,
    load: async () =>
      !params.shareRead
        ? await loadOnce()
        : await joinSharedUsageRead({
            reads: sharedSessionsUsageReads,
            key:
              params.projection === "activity"
                ? JSON.stringify([cacheKey, params.creatorKey])
                : cacheKey,
            configRef: params.configRef,
            access: params.visibilityIdentity
              ? `${readUserProfileAliasRevision()}:${readGatewayAccessRevision()}`
              : "",
            load: (signal) => runWithUsageRequestBudget(signal, loadOnce),
          }),
    canReuse: (result) =>
      (!result.scopedCreatorKey || result.scopedCreatorKey === params.creatorKey) &&
      result.readRevision === revision &&
      !sessionsChangedSince(result.changeRevision, result.changeKeys) &&
      (result.summed !== undefined ||
        !params.visibilityIdentity ||
        result.accessRevision === readGatewayAccessRevision()),
    isComplete: (result) =>
      result.readRevision === revision &&
      (!result.cacheStatus || result.cacheStatus.status === "fresh"),
  });
}

type ReadInterimCostSummary = () => CostUsageSummary | undefined;

type CostUsageSummaryParams = {
  startMs: number;
  endMs: number;
  dayBucket?: UsageDailyBucket;
  config: OpenClawConfig;
  agentId?: string;
  agentScope?: "all";
  onPendingRefresh?: (request: UsageCostRefreshRequest) => void;
};

function costUsageCacheLookup(params: CostUsageSummaryParams) {
  const allAgents = params.agentScope === "all";
  const agentId = allAgents
    ? undefined
    : normalizeAgentId(params.agentId ?? resolveSessionAgentId({ config: params.config }));
  const dayBucketKey = usageDayBucketCacheKey(params.dayBucket);
  const cacheKey = `${allAgents ? "all" : `agent:${agentId}`}:${params.startMs}-${params.endMs}:${dayBucketKey}`;
  const revision = `${getSessionCostUsageUpdatedAt()}:${readSessionTranscriptUpdateVersion()}:${readSessionRowChangeRevision()}:${getActiveRemoteModelCatalog(params.config)?.revision ?? ""}`;
  return {
    allAgents,
    agentId,
    entry: { cache: costUsageCache, cacheKey, configRef: params.config, revision },
  };
}

export function isCostUsageSummaryComplete(summary: CostUsageSummary): boolean {
  return !summary.cacheStatus || summary.cacheStatus.status === "fresh";
}

export function readRetainedCostUsageSummary(
  params: CostUsageSummaryParams,
): CostUsageSummary | undefined {
  return readRetainedUsageResult(costUsageCacheLookup(params).entry);
}

export async function loadCostUsageSummaryCached(
  params: CostUsageSummaryParams,
  onInterim?: (read: ReadInterimCostSummary) => void,
): Promise<CostUsageSummary> {
  const { allAgents, agentId, entry } = costUsageCacheLookup(params);
  return await loadUsageResultCached({
    ...entry,
    shareInFlight: false,
    revisionOnly: true,
    load: () => {
      if (allAgents) {
        return loadAllAgentCostUsageSummary(params, onInterim);
      }
      let interim: CostUsageSummary | undefined;
      onInterim?.(() => interim);
      return loadCostUsageSummaryFromCache({
        ...params,
        agentId: expectDefined(agentId, "non-aggregate usage agent id"),
        requestRefresh: true,
        onInterim: (summary) => {
          interim = summary;
        },
      });
    },
    isComplete: isCostUsageSummaryComplete,
  });
}

async function loadAllAgentCostUsageSummary(
  params: CostUsageSummaryParams,
  onInterim?: (read: ReadInterimCostSummary) => void,
): Promise<CostUsageSummary> {
  let rosterChanged = false;
  let interim: ReadInterimCostSummary | undefined;
  onInterim?.(() => interim?.());
  const read = async () => {
    const pending: UsageCostRefreshRequest[] = [];
    interim = undefined;
    const agentIds = (await listGatewayAgentsBasic(params.config)).agents.map((agent) =>
      normalizeAgentId(agent.id),
    );
    const available: CostUsageSummary[] = [];
    if (!rosterChanged) {
      interim = () =>
        Object.keys(available).length === agentIds.length
          ? mergeAgentCostUsageSummaries(available)
          : undefined;
    }
    const summaries = await runUsageAgentTasks(
      agentIds.map((agentId, index) => async () => {
        const summary = await loadCostUsageSummaryFromCache({
          ...params,
          agentId,
          requestRefresh: true,
          onPendingRefresh: params.onPendingRefresh ? (target) => pending.push(target) : undefined,
          onInterim: (current) => {
            available[index] = current;
          },
        });
        available[index] = summary;
        return summary;
      }),
    );
    return { summary: mergeAgentCostUsageSummaries(summaries), pending };
  };
  const { summary, pending } = await readWithSessionStoreTopology(read, () => {
    rosterChanged = true;
    interim = undefined;
  });
  for (const target of pending) {
    params.onPendingRefresh?.(target);
  }
  return summary;
}

function mergeAgentCostUsageSummaries(summaries: CostUsageSummary[]): CostUsageSummary {
  const dailyByDate = new Map<string, CostUsageTotals & { date: string }>();
  const totals = createEmptyCostUsageTotals();
  let cacheStatus: UsageCacheStatus | undefined;
  let updatedAt = 0;
  let days = 0;
  for (const summary of summaries) {
    updatedAt = Math.max(updatedAt, summary.updatedAt);
    days = Math.max(days, summary.days);
    addCostUsageTotals(totals, summary.totals);
    if (summary.cacheStatus) {
      cacheStatus = mergeUsageCacheStatus(cacheStatus, summary.cacheStatus);
    }
    for (const day of summary.daily) {
      const entry = dailyByDate.get(day.date) ?? {
        date: day.date,
        ...createEmptyCostUsageTotals(),
      };
      addCostUsageTotals(entry, day);
      dailyByDate.set(day.date, entry);
    }
  }
  return {
    updatedAt,
    days,
    daily: Array.from(dailyByDate.values()).toSorted((a, b) => a.date.localeCompare(b.date)),
    totals,
    ...(cacheStatus ? { cacheStatus } : {}),
  };
}
