import type { NormalizedUsage } from "../agents/usage.js";
import type { Usage } from "../llm/types.js";
export type {
  SessionUsageTimePoint,
  SessionUsageTimeSeries,
} from "../shared/session-usage-timeseries-types.js";

export type CostBreakdown = Partial<Usage["cost"]>;

export type UsageCostTranscriptFile = {
  filePath: string;
  sourcePath: string;
  mtimeMs: number;
  sessionId?: string;
  device?: number;
  inode?: number;
  eventCount?: number;
  maxSeq?: number;
  generation?: string | null;
  rewriteUpdatedAtMs?: number;
  cold?: boolean;
} & ({ kind: "jsonl"; size: number } | { kind: "sqlite"; size: number | undefined });

export type ParsedTranscriptEntry = {
  role?: "user" | "assistant";
  timestamp?: Date;
  durationMs?: number;
  usage?: NormalizedUsage;
  costTotal?: number;
  costBreakdown?: CostBreakdown;
  provider?: string;
  model?: string;
  stopReason?: string;
  toolNames: string[];
  toolResultCounts: { total: number; errors: number };
};

export type UsageRollupTiming = {
  userTimestamps: WeakMap<ParsedTranscriptEntry, number>;
  activeUserTimestamp?: number;
};

export type CostUsageTotals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  totalCost: number;
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  missingCostEntries: number;
  cacheUnmeasuredInput: number;
  missingCostByModel?: Record<string, number>;
};

type CostUsageDailyEntry = CostUsageTotals & {
  date: string;
};

export type CostUsageSummary = {
  updatedAt: number;
  days: number;
  daily: CostUsageDailyEntry[];
  totals: CostUsageTotals;
  cacheStatus?: {
    status: "fresh" | "partial" | "stale" | "refreshing";
    cachedFiles: number;
    pendingFiles: number;
    staleFiles: number;
    refreshedAt?: number;
    partial?: { reason: "aggregate-boundary" | "replay-budget"; message: string };
  };
  partial?: { reason: "time-budget"; message: string };
};

export type UsageCacheStatus = NonNullable<CostUsageSummary["cacheStatus"]>;

export type UsageModelMode = "grouped" | "monthly" | "search" | "exact";

export type UsageCivilDays = { from: string; through: string };

export type UsageDailyBucket =
  | { mode: "utc-offset"; utcOffsetMinutes: number; civilDays?: never }
  | { mode: "time-zone"; timeZone: string; civilDays?: UsageCivilDays };

type SessionDailyUsage = CostUsageTotals & {
  date: string;
  tokens: number;
  cost: number;
};

export type SessionDailyMessageCounts = SessionMessageCounts & {
  date: string;
};

export type SessionUtcQuarterHourMessageCounts = SessionMessageCounts & {
  date: string;
  quarterIndex: number;
};

export type SessionUtcQuarterHourTokenUsage = {
  date: string;
  quarterIndex: number;
  cacheUnmeasuredInput?: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  totalCost: number;
};

export type SessionLatencyStats = {
  count: number;
  avgMs: number;
  p95Ms: number;
  minMs: number;
  maxMs: number;
  timedMs?: number;
  timedTokens?: number;
  timedCost?: number;
};

export type SessionDailyLatency = Omit<SessionLatencyStats, "p95Ms"> & {
  date: string;
  p95Ms?: number;
};

export type SessionDailyModelUsage = {
  date: string;
  provider?: string;
  model?: string;
  tokens: number;
  cost: number;
  count: number;
};

export type SessionMessageCounts = {
  total: number;
  user: number;
  assistant: number;
  toolCalls: number;
  toolResults: number;
  errors: number;
};

export type SessionToolUsage = {
  totalCalls: number;
  uniqueTools: number;
  tools: Array<{ name: string; count: number }>;
};

export type SessionModelUsage = {
  provider?: string;
  model?: string;
  count: number;
  totals: CostUsageTotals;
};

export type SessionCostSummary = CostUsageTotals & {
  computedAt?: number;
  staleSince?: number;
  refreshing?: boolean;
  sessionId?: string;
  sessionFile?: string;
  firstActivity?: number;
  lastActivity?: number;
  durationMs?: number;
  activityDates?: string[];
  dailyBreakdown?: SessionDailyUsage[];
  dailyMessageCounts?: SessionDailyMessageCounts[];
  utcQuarterHourMessageCounts?: SessionUtcQuarterHourMessageCounts[];
  utcQuarterHourTokenUsage?: SessionUtcQuarterHourTokenUsage[];
  dailyLatency?: SessionDailyLatency[];
  dailyModelUsage?: SessionDailyModelUsage[];
  messageCounts?: SessionMessageCounts;
  toolUsage?: SessionToolUsage;
  modelUsage?: SessionModelUsage[];
  confirmedUnknownNames?: { model?: true; provider?: true };
  latency?: SessionLatencyStats;
};

export type DiscoveredSession = {
  sessionId: string;
  sessionFile: string;
  mtime: number;
};

export type SessionLogEntry = {
  timestamp: number;
  role: "user" | "assistant" | "tool" | "toolResult";
  content: string;
  tokens?: number;
  cost?: number;
};
