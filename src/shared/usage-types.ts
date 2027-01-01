import type { SessionCreatedActor } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { SessionSystemPromptReport } from "../config/sessions/types.js";
import type {
  CostUsageSummary,
  SessionCostSummary,
  SessionDailyLatency,
  SessionDailyModelUsage,
  SessionLatencyStats,
  SessionMessageCounts,
  SessionModelUsage,
  SessionToolUsage,
} from "../infra/session-cost-usage.types.js";

export type SessionCostUsagePublication = {
  agentId: string;
  usageUpdatedAt: number;
  usageRefreshFailed?: true;
};

export type SessionUsageCreator = {
  key: string;
  actor?: SessionCreatedActor;
  sessionCount?: number;
};

type UsageLocalHours = {
  values: Float64Array;
  precise: boolean;
};

export type UsageOverviewSessionSummary = SessionCostSummary & {
  localHours?: UsageLocalHours;
  uncertainModels?: ReadonlySet<SessionModelUsage | SessionDailyModelUsage>;
};

export type SessionUsageEntry = {
  key: string;
  label?: string;
  sessionId?: string;
  scope?: "instance" | "family";
  sessionFamilyKey?: string;
  currentSessionId?: string;
  includedSessionIds?: string[];
  historicalInstanceCount?: number;
  updatedAt?: number;
  agentId?: string;
  createdActor?: SessionCreatedActor;
  creatorKey?: string;
  channel?: string;
  chatType?: string;
  origin?: {
    label?: string;
    provider?: string;
    surface?: string;
    chatType?: string;
    from?: string;
    to?: string;
    accountId?: string;
    threadId?: string | number;
  };
  modelOverride?: string;
  providerOverride?: string;
  modelProvider?: string;
  model?: string;
  usage: UsageOverviewSessionSummary | null;
  computing?: boolean;
  hasContextWeight?: boolean;
  contextWeight?: SessionSystemPromptReport | null;
};

export type SessionsUsageAggregates = {
  sessionCount?: number;
  longestSessionDurationMs?: number;
  messages: SessionMessageCounts;
  tools: SessionToolUsage;
  byModel: SessionModelUsage[];
  byProvider: SessionModelUsage[];
  byAgent: Array<{ agentId: string; totals: CostUsageSummary["totals"] }>;
  byChannel: Array<{ channel: string; totals: CostUsageSummary["totals"] }>;
  byCreator?: Array<
    SessionUsageCreator & {
      totals: CostUsageSummary["totals"];
      sessionCount: number;
      daily: CostUsageSummary["daily"];
      sessionActivity: Array<{ dates: string[]; sessionCount: number }>;
    }
  >;
  costDaily?: CostUsageSummary["daily"];
  latency?: SessionLatencyStats;
  dailyLatency?: SessionDailyLatency[];
  modelDaily?: SessionDailyModelUsage[];
  daily: Array<{
    date: string;
    tokens: number;
    cost: number;
    messages: number;
    toolCalls: number;
    errors: number;
  }>;
};

export type SessionsUsageResult = {
  updatedAt: number;
  comparisonRevision?: string;
  startDate: string;
  endDate: string;
  sessions: SessionUsageEntry[];
  totals: CostUsageSummary["totals"];
  aggregates: SessionsUsageAggregates;
  creatorOptions?: SessionUsageCreator[];
  cacheStatus?: CostUsageSummary["cacheStatus"];
  overview?: SessionsUsageOverview;
  partial?: {
    reason: "time-budget" | "aggregate-boundary" | "summarizing" | "replay-budget";
    message: string;
  };
};

export type ActivityUsageResult = Pick<
  SessionsUsageResult,
  "updatedAt" | "startDate" | "endDate" | "cacheStatus" | "partial"
> & { aggregates: Pick<SessionsUsageAggregates, "byCreator"> };

export type UsageCreatorModel = { provider?: string | null; model?: string | null };

export type UsageSearchAxis = "provider" | "model";

export type UsageOverviewOptions = {
  verifiedNames?: Partial<Record<UsageSearchAxis, Set<string>>>;
  creatorModel?: UsageCreatorModel;
  limit?: number;
  offset?: number;
  query?: string;
  selectedDays?: string[];
  selectedHours?: number[];
  selectedSessions?: string[];
  recentKeys?: string[];
  sort?: "recent" | "tokens" | "cost" | "messages" | "errors";
  sortDirection?: "asc" | "desc";
};

export type SessionsUsageOverview = {
  creatorModelUsage?: UsageCreatorModel & { rows: Array<{ key: string; tokens: number }> };
  total: number;
  unfilteredSessionCount: number;
  selectedSessionCount: number;
  selectedRowCount: number;
  selectedUsageComplete?: boolean;
  selectedRows: SessionUsageEntry[];
  tableSessionCount: number;
  tableTotals: {
    tokens: number;
    cost: number;
    errors: number;
  };
  offset: number;
  limit: number;
  queryWarnings: string[];
  hourTokens: number[];
  weekdayTokens: number[];
  hasTimelineData: boolean;
  durationMs: number;
  durationCount: number;
  hourlyMessages: number[];
  hourlyErrors: number[];
  filterOptions: Record<"agent" | "channel" | "provider" | "model" | "tool", string[]>;
  filterOptionCounts?: UsageFilterOptionCounts;
};

export type UsageFilterOptionCounts = Record<
  "agent" | "channel" | "provider" | "model" | "tool",
  Record<string, number>
>;

export type UsageCreatorModelCheck = {
  creatorKey: string;
  agentId?: string;
  key?: string;
  sessionId?: string;
  sessionFile?: string;
  possibleTokens: number;
  calls: number;
};

export type UsageOverviewSlice = Pick<SessionsUsageResult, "sessions" | "totals" | "aggregates"> & {
  overview: SessionsUsageOverview;
  creatorModelChecks?: UsageCreatorModelCheck[];
};
