import { expectDefined } from "@openclaw/normalization-core";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getSessionCostUsageUpdatedAt } from "../../infra/session-cost-usage-events.js";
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
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { SessionsUsageResult } from "../../shared/usage-types.js";
import {
  readUserProfileAliasRevision,
  readUserProfileVersion,
} from "../../state/user-profile-events.js";
import { listGatewayAgentsBasic } from "../agent-list.js";
import { readGatewayAccessRevision } from "../gateway-access-revision.js";
import { loadUsageResultCached, type UsageCacheEntry } from "./usage-cache.js";
import type { UsageOverviewUsage } from "./usage-overview-report.js";
import type { UsageOverviewSqlSummary } from "./usage-overview-sql.js";
import { mergeUsageCacheStatus, runUsageAgentTasks } from "./usage-session-loading.js";
import type { UsageSessionSelection, UsageGroupingMode } from "./usage-session-selection.js";

const costUsageCache = new Map<string, UsageCacheEntry<CostUsageSummary>>();
export type SessionsUsageSnapshot = Pick<
  SessionsUsageResult,
  "updatedAt" | "sessions" | "cacheStatus" | "partial"
> & {
  sources: UsageSessionSelection[];
  overviewUsage?: UsageOverviewUsage;
  summed?: UsageOverviewSqlSummary;
  sessionRevision: number;
  changeKeys: ReadonlySet<string> | "any";
};
type SessionsUsageCacheValue = SessionsUsageSnapshot & {
  changeRevision: number;
  accessRevision: number;
};
const USAGE_CHANGE_LOG_MAX = 4096;
const usageSessionChanges = resolveGlobalSingleton(
  Symbol.for("openclaw.usageSessionChanges"),
  (): {
    revision: number;
    floor: number;
    log: Array<{ revision: number; key?: string }>;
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
  });
  return usageSessionChanges.revision;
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
  projection: "overview" | "detail";
  includeAllContext: boolean;
  summedPage?: string;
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
    params.creatorKey,
    params.projection,
    params.includeAllContext,
    params.summedPage,
    ...(params.visibilityIdentity ? [params.visibilityIdentity] : []),
  ]);
}

export async function loadSessionsUsageSnapshotCached(
  params: SessionsUsageCacheKeyParams & {
    load: () => Promise<SessionsUsageSnapshot>;
  },
): Promise<SessionsUsageSnapshot> {
  const restricted = params.visibilityIdentity ? `:${readUserProfileAliasRevision()}` : "";
  return await loadUsageResultCached({
    cache: sessionsUsageCache,
    maxEntries: 8,
    shareInFlight: false,
    cacheKey: sessionsUsageCacheKey(params),
    configRef: params.configRef,
    revision: `${readUserProfileVersion()}:${getSessionCostUsageUpdatedAt()}:${readSessionTranscriptUpdateVersion()}:${getActiveRemoteModelCatalog(params.configRef)?.revision ?? ""}${restricted}`,
    revisionOnly: true,
    load: async () => {
      const changeRevision = trackUsageSessionChanges();
      const accessRevision = readGatewayAccessRevision();
      return { ...(await params.load()), changeRevision, accessRevision };
    },
    canReuse: (result) =>
      !sessionsChangedSince(result.changeRevision, result.changeKeys) &&
      (result.summed !== undefined ||
        !params.visibilityIdentity ||
        result.accessRevision === readGatewayAccessRevision()),
    isComplete: (result) => !result.cacheStatus || result.cacheStatus.status === "fresh",
  });
}

export async function loadCostUsageSummaryCached(params: {
  startMs: number;
  endMs: number;
  dayBucket?: UsageDailyBucket;
  config: OpenClawConfig;
  agentId?: string;
  agentScope?: "all";
}): Promise<CostUsageSummary> {
  const allAgents = params.agentScope === "all";
  const agentId = allAgents
    ? undefined
    : normalizeAgentId(params.agentId ?? resolveSessionAgentId({ config: params.config }));
  const dayBucketKey = usageDayBucketCacheKey(params.dayBucket);
  const cacheKey = `${allAgents ? "all" : `agent:${agentId}`}:${params.startMs}-${params.endMs}:${dayBucketKey}`;
  return await loadUsageResultCached({
    cache: costUsageCache,
    shareInFlight: false,
    revisionOnly: true,
    cacheKey,
    configRef: params.config,
    revision: `${getSessionCostUsageUpdatedAt()}:${readSessionTranscriptUpdateVersion()}:${readSessionRowChangeRevision()}:${getActiveRemoteModelCatalog(params.config)?.revision ?? ""}`,
    load: () =>
      allAgents
        ? loadAllAgentCostUsageSummary(params)
        : loadCostUsageSummaryFromCache({
            ...params,
            agentId: expectDefined(agentId, "non-aggregate usage agent id"),
            requestRefresh: true,
          }),
    isComplete: (result) => !result.cacheStatus || result.cacheStatus.status === "fresh",
  });
}

async function loadAllAgentCostUsageSummary(params: {
  startMs: number;
  endMs: number;
  dayBucket?: UsageDailyBucket;
  config: OpenClawConfig;
}): Promise<CostUsageSummary> {
  return readWithSessionStoreTopology(async () => {
    const agentIds = (await listGatewayAgentsBasic(params.config)).agents.map((agent) =>
      normalizeAgentId(agent.id),
    );
    const summaries = await runUsageAgentTasks(
      agentIds.map(
        (agentId) => () =>
          loadCostUsageSummaryFromCache({
            ...params,
            agentId,
            requestRefresh: true,
          }),
      ),
    );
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
  });
}
