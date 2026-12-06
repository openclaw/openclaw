import { computeLatencyStats, type SessionUsageRollupData } from "./session-cost-usage-rollup.js";
import type { CostUsageTotals } from "./session-cost-usage.types.js";

/** Quarter time of the row that holds usage without timestamps. */
export const UNTIMESTAMPED_USAGE_QUARTER = -1;

export type UsageTotalsColumns = {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  total_tokens: number;
  total_cost: number;
  input_cost: number;
  output_cost: number;
  cache_read_cost: number;
  cache_write_cost: number;
  missing_cost_entries: number;
  cache_unmeasured_input: number;
};

export const TOTAL_COLUMNS = [
  "input",
  "output",
  "cache_read",
  "cache_write",
  "total_tokens",
  "total_cost",
  "input_cost",
  "output_cost",
  "cache_read_cost",
  "cache_write_cost",
  "missing_cost_entries",
  "cache_unmeasured_input",
] as const satisfies ReadonlyArray<keyof UsageTotalsColumns>;

export type SessionUsageQuarterRow = UsageTotalsColumns & {
  quarter_time: number;
  first_offset_ms: number;
  last_offset_ms: number;
  messages_total: number;
  messages_user: number;
  messages_assistant: number;
  tool_calls: number;
  tool_results: number;
  errors: number;
  latency_count: number;
  latency_sum: number;
  latency_min: number;
  latency_max: number;
  latency_p95: number;
  timed_ms: number;
  timed_tokens: number;
  timed_cost: number;
};

export type SessionUsageModelRow = UsageTotalsColumns & {
  quarter_time: number;
  provider: string;
  model: string;
  calls: number;
};

export type SessionUsageToolRow = { quarter_time: number; tool: string; calls: number };

/** Message count columns of a quarter row, in `MESSAGE_FIELDS` order. */
export const MESSAGE_COLUMNS = [
  "messages_total",
  "messages_user",
  "messages_assistant",
  "tool_calls",
  "tool_results",
  "errors",
] as const satisfies ReadonlyArray<keyof SessionUsageQuarterRow>;

/** One month (or the untimestamped part) of a source's usage, as table rows. */
export type SessionUsageRows = {
  quarters: SessionUsageQuarterRow[];
  models: SessionUsageModelRow[];
  tools: SessionUsageToolRow[];
};

function totalsColumns(totals: CostUsageTotals): UsageTotalsColumns {
  return {
    input: totals.input,
    output: totals.output,
    cache_read: totals.cacheRead,
    cache_write: totals.cacheWrite,
    total_tokens: totals.totalTokens,
    total_cost: totals.totalCost,
    input_cost: totals.inputCost,
    output_cost: totals.outputCost,
    cache_read_cost: totals.cacheReadCost,
    cache_write_cost: totals.cacheWriteCost,
    missing_cost_entries: totals.missingCostEntries,
    cache_unmeasured_input: totals.cacheUnmeasuredInput,
  };
}

function addQuarter(
  rows: SessionUsageRows,
  quarterTime: number,
  bucket: SessionUsageRollupData["untimestamped"] &
    Partial<
      Pick<
        SessionUsageRollupData["buckets"][string],
        "latency" | "firstTimestampMs" | "lastTimestampMs"
      >
    >,
) {
  const latency = bucket.latency ? computeLatencyStats(bucket.latency) : undefined;
  const timestampMs = Math.max(quarterTime, 0);
  rows.quarters.push({
    quarter_time: quarterTime,
    first_offset_ms: (bucket.firstTimestampMs ?? timestampMs) - timestampMs,
    last_offset_ms: (bucket.lastTimestampMs ?? timestampMs) - timestampMs,
    ...totalsColumns(bucket.totals),
    messages_total: bucket.messageCounts.total,
    messages_user: bucket.messageCounts.user,
    messages_assistant: bucket.messageCounts.assistant,
    tool_calls: bucket.messageCounts.toolCalls,
    tool_results: bucket.messageCounts.toolResults,
    errors: bucket.messageCounts.errors,
    latency_count: latency?.count ?? 0,
    latency_sum: latency && bucket.latency ? bucket.latency.sum : 0,
    latency_min: latency?.minMs ?? 0,
    latency_max: latency?.maxMs ?? 0,
    latency_p95: latency?.p95Ms ?? 0,
    timed_ms: latency?.timedMs ?? 0,
    timed_tokens: latency?.timedTokens ?? 0,
    timed_cost: latency?.timedCost ?? 0,
  });
  // Two model entries can share an identity once missing parts become empty strings.
  const models = new Map<string, SessionUsageModelRow>();
  for (const model of bucket.models) {
    const provider = model.provider ?? "";
    const name = model.model ?? "";
    const key = JSON.stringify([provider, name]);
    const current = models.get(key);
    if (!current) {
      models.set(key, {
        quarter_time: quarterTime,
        provider,
        model: name,
        calls: model.count,
        ...totalsColumns(model.totals),
      });
      continue;
    }
    const added = totalsColumns(model.totals);
    current.calls += model.count;
    for (const column of TOTAL_COLUMNS) {
      current[column] += added[column];
    }
  }
  rows.models.push(...models.values());
  const tools = new Map<string, number>();
  for (const tool of bucket.tools) {
    tools.set(tool.name, (tools.get(tool.name) ?? 0) + tool.count);
  }
  for (const [tool, calls] of tools) {
    rows.tools.push({ quarter_time: quarterTime, tool, calls });
  }
}

function hasUsage(bucket: SessionUsageRollupData["untimestamped"]): boolean {
  return (
    bucket.messageCounts.total > 0 ||
    bucket.totals.totalTokens > 0 ||
    bucket.totals.totalCost > 0 ||
    bucket.totals.missingCostEntries > 0 ||
    bucket.models.length > 0 ||
    bucket.tools.length > 0
  );
}

/** Rows of one month partition: one quarter row per quarter-hour bucket. */
export function sessionUsageRowsFromMonth(
  month: Pick<SessionUsageRollupData, "buckets">,
): SessionUsageRows {
  const rows: SessionUsageRows = { quarters: [], models: [], tools: [] };
  for (const bucket of Object.values(month.buckets).toSorted(
    (left, right) => left.timestampMs - right.timestampMs,
  )) {
    addQuarter(rows, bucket.timestampMs, bucket);
  }
  return rows;
}

/** The untimestamped part of a rollup; empty when it holds no usage. */
export function sessionUsageRowsFromUntimestamped(
  untimestamped: SessionUsageRollupData["untimestamped"],
): SessionUsageRows {
  const rows: SessionUsageRows = { quarters: [], models: [], tools: [] };
  if (hasUsage(untimestamped)) {
    addQuarter(rows, UNTIMESTAMPED_USAGE_QUARTER, untimestamped);
  }
  return rows;
}
