import { hash } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { racePromiseWithAbortSignal } from "../../../packages/retry/src/index.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getSessionCostUsageUpdatedAt } from "../../infra/session-cost-usage-events.js";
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
import { readSessionTranscriptUpdateVersion } from "../../sessions/transcript-events.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { SessionsUsageResult } from "../../shared/usage-types.js";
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
import type { UsageOverviewSqlSummary } from "./usage-overview-sql.js";
import {
  mergeUsageCacheStatus,
  runUsageAgentTasks,
  runWithUsageRequestBudget,
  type UsageRequestBudget,
} from "./usage-session-loading.js";
import type { UsageSessionSelection, UsageGroupingMode } from "./usage-session-selection.js";

const costUsageCache = new Map<string, UsageCacheEntry<CostUsageSummary>>();
export type SessionsUsageSnapshot = Pick<
  SessionsUsageResult,
  "updatedAt" | "sessions" | "cacheStatus" | "partial"
> & {
  sourceRevision?: UsageSnapshotRevision;
  scopedCreatorKey?: string;
  sources: UsageSessionSelection[];
  overviewUsage?: UsageOverviewUsage;
  summed?: UsageOverviewSqlSummary;
  sessionRevision: number;
  changeKeys: ReadonlySet<string> | "any";
};
type UsageSnapshotRevision = {
  agentId?: string;
  changeRevision: number;
  accessRevision: number;
  readRevision: string;
};
type SessionsUsageCacheValue = SessionsUsageSnapshot & { sourceRevision: UsageSnapshotRevision };
const USAGE_CHANGE_LOG_MAX = 4096;
const usageSessionChanges = resolveGlobalSingleton(
  Symbol.for("openclaw.usageSessionChanges"),
  (): {
    revision: number;
    floor: number;
    log: Array<{ revision: number; key?: string; agentId?: string }>;
    stop?: () => void;
    snapshots: Map<string, UsageCacheEntry<SessionsUsageCacheValue>>;
  } => ({ revision: 0, floor: 0, log: [], snapshots: new Map() }),
  (changes) => {
    changes.stop?.();
    changes.stop = undefined;
    changes.snapshots.clear();
    changes.log.length = 0;
    changes.floor = changes.revision;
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

function trackUsageSessionChanges(): number {
  usageSessionChanges.stop ??= sessionChanges.subscribeFacts((change) => {
    if (!sessionChangeScopeAffectsStoredRows(change)) {
      return;
    }
    const changes = usageSessionChanges;
    changes.revision += 1;
    changes.log.push({
      revision: changes.revision,
      ...("all" in change
        ? { agentId: typeof change.scope === "object" ? change.scope.agentId : undefined }
        : { key: change.sessionKey }),
    });
    if (changes.log.length > USAGE_CHANGE_LOG_MAX) {
      changes.floor = changes.log.shift()!.revision;
    }
  });
  return usageSessionChanges.revision;
}

function currentUsageRevision(
  result: SessionsUsageSnapshot,
  revision: string,
  visibilityIdentity?: string,
) {
  const source = result.sourceRevision;
  if (
    !source ||
    source.readRevision !== revision ||
    (!result.summed && visibilityIdentity && source.accessRevision !== readGatewayAccessRevision())
  ) {
    return undefined;
  }
  const { floor, log } = usageSessionChanges;
  const keys = result.changeKeys;
  const latest =
    keys === "any"
      ? usageSessionChanges.revision
      : (log.findLast(({ key, agentId }) =>
          key === undefined
            ? !agentId || !source.agentId || agentId === source.agentId
            : keys.has(key),
        )?.revision ?? floor);
  return latest > source.changeRevision ? undefined : latest;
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

function sessionsUsageRevision(
  params: Pick<SessionsUsageCacheKeyParams, "configRef" | "visibilityIdentity" | "agentId">,
) {
  return `${readUserProfileVersion()}:${getSessionCostUsageUpdatedAt(params.agentId)}:${readSessionTranscriptUpdateVersion(params.agentId)}:${getActiveRemoteModelCatalog(params.configRef)?.revision ?? ""}${params.visibilityIdentity ? `:${readUserProfileAliasRevision()}` : ""}`;
}

export function captureUsageSnapshotRevision(
  configRef: OpenClawConfig,
  visibilityIdentity?: string,
  agentId?: string,
): UsageSnapshotRevision {
  return {
    agentId,
    changeRevision: trackUsageSessionChanges(),
    accessRevision: readGatewayAccessRevision(),
    readRevision: sessionsUsageRevision({ configRef, visibilityIdentity, agentId }),
  };
}

export function usageComparisonRevision(
  configRef: OpenClawConfig,
  snapshot: SessionsUsageSnapshot,
  totalTokens: number,
  visibilityIdentity?: string,
) {
  const revision = sessionsUsageRevision({
    configRef,
    visibilityIdentity,
    agentId: snapshot.sourceRevision?.agentId,
  });
  const scoped = currentUsageRevision(snapshot, revision, visibilityIdentity);
  if (scoped === undefined) {
    return undefined;
  }
  return hash("sha256", JSON.stringify([revision, scoped, visibilityIdentity, totalTokens]));
}

export async function loadSessionsUsageSnapshotCached(
  params: SessionsUsageCacheKeyParams & {
    shareRead: boolean;
    load: (
      budget?: UsageRequestBudget,
      beginStoreRead?: () => void,
      sourceRevision?: UsageSnapshotRevision,
    ) => Promise<SessionsUsageSnapshot>;
  },
): Promise<SessionsUsageSnapshot> {
  const revision = sessionsUsageRevision(params);
  const cacheKey = sessionsUsageCacheKey(params);
  const loadOnce = async (budget?: UsageRequestBudget): Promise<SessionsUsageCacheValue> => {
    const sourceRevision = captureUsageSnapshotRevision(
      params.configRef,
      params.visibilityIdentity,
      params.agentId,
    );
    const snapshot = await params.load(
      budget,
      () => {
        sourceRevision.changeRevision = trackUsageSessionChanges();
      },
      sourceRevision,
    );
    return { ...snapshot, sourceRevision };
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
      currentUsageRevision(result, revision, params.visibilityIdentity) !== undefined,
    isComplete: (result) =>
      result.sourceRevision.readRevision === revision &&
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
