import type { NormalizedUsage } from "../agents/usage.js";
import type { Usage } from "../llm/types.js";
export type {
  SessionUsageTimePoint,
  SessionUsageTimeSeries,
} from "../shared/session-usage-timeseries-types.js";

export type CostBreakdown = Partial<Usage["cost"]>;

export type UsageCostTranscriptFile = {
  filePath: string;
  /** Durable identity when filePath is a transient archive materialization. */
  sourcePath: string;
  kind: "jsonl" | "sqlite";
  size: number;
  mtimeMs: number;
  sessionId?: string;
  device?: number;
  inode?: number;
  eventCount?: number;
  maxSeq?: number;
  generation?: string | null;
  cold?: boolean;
};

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

/**
 * Canonical latency inputs for one full transcript scan.
 *
 * `userTimestamps` names each billed reply's own user turn, so a displaced path
 * measures inside itself. `activeUserTimestamp` is the continuation cursor the
 * next append-only scan measures its first reply against.
 */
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
  // Cost breakdown by token type (from actual API data when available)
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  missingCostEntries: number;
  /**
   * Input and cache-write tokens of calls whose provider reported no cache read count. Their
   * cache use is unknown, so cache hit rates leave them out instead of counting misses.
   */
  cacheUnmeasuredInput: number;
  /** Missing-cost entry counts keyed by the raw `provider/model` attribution. */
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
    partial?: { reason: "aggregate-boundary"; message: string };
  };
};

export type UsageCacheStatus = NonNullable<CostUsageSummary["cacheStatus"]>;

export type UsageCivilDays = { from: string; through: string };

export type UsageDailyBucket =
  | { mode: "utc-offset"; utcOffsetMinutes: number; civilDays?: never }
  | { mode: "time-zone"; timeZone: string; civilDays?: UsageCivilDays };

type SessionDailyUsage = CostUsageTotals & {
  date: string; // YYYY-MM-DD
  tokens: number;
  cost: number;
};

export type SessionDailyMessageCounts = SessionMessageCounts & {
  date: string; // YYYY-MM-DD
};

export type SessionUtcQuarterHourMessageCounts = SessionMessageCounts & {
  date: string; // YYYY-MM-DD (UTC)
  quarterIndex: number; // 0-95, UTC quarter-hour bucket (index = floor((utcH * 60 + utcM) / 15))
};

export type SessionUtcQuarterHourTokenUsage = {
  date: string; // YYYY-MM-DD (UTC)
  quarterIndex: number; // 0-95, UTC quarter-hour bucket (index = floor((utcH * 60 + utcM) / 15))
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  // Uses the same token total basis as CostUsageTotals: usage.total when present,
  // otherwise input + output + cacheRead + cacheWrite.
  totalTokens: number;
  totalCost: number;
};

export type SessionLatencyStats = {
  count: number;
  avgMs: number;
  /**
   * Detail report: p95 of 10,000 timed turns from the most recently active sessions in the
   * range, exact when the range has fewer; with more than one agent, the highest per-agent p95.
   * Per session: exact p95 of its turns in the range. The overview, and a detail range without
   * any timed transcript turn (all cold-stored or deleted), keep the largest stored quarter p95.
   */
  p95Ms: number;
  minMs: number;
  maxMs: number;
  timedMs?: number;
  timedTokens?: number;
  timedCost?: number;
};

/** Daily latency carries no p95; `p95Ms` is omitted. */
export type SessionDailyLatency = Omit<SessionLatencyStats, "p95Ms"> & {
  date: string; // YYYY-MM-DD
  p95Ms?: number;
};

export type SessionDailyModelUsage = {
  date: string; // YYYY-MM-DD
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
  activityDates?: string[]; // YYYY-MM-DD dates when session had activity
  dailyBreakdown?: SessionDailyUsage[]; // Per-day token/cost breakdown
  dailyMessageCounts?: SessionDailyMessageCounts[];
  utcQuarterHourMessageCounts?: SessionUtcQuarterHourMessageCounts[]; // UTC quarter-hour buckets for precise hourly stats
  utcQuarterHourTokenUsage?: SessionUtcQuarterHourTokenUsage[]; // UTC quarter-hour buckets for precise token mosaic stats
  dailyLatency?: SessionDailyLatency[];
  dailyModelUsage?: SessionDailyModelUsage[];
  messageCounts?: SessionMessageCounts;
  toolUsage?: SessionToolUsage;
  modelUsage?: SessionModelUsage[];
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
