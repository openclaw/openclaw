import {
  mergeUsageModelMetadata,
  usageDailyModelGroup,
  usageDailyModelIdentity,
  usageModelGroup,
  usageModelIdentity,
} from "../shared/usage-aggregates.js";
import { includesUsageDay } from "../shared/usage-calendar.js";
import {
  addCostUsageTotals,
  cloneCostUsageTotals,
  createEmptyCostUsageTotals,
} from "./session-cost-usage-totals.js";
import type {
  CostUsageTotals,
  SessionCostSummary,
  SessionDailyLatency,
  SessionDailyMessageCounts,
  SessionDailyModelUsage,
  SessionLatencyStats,
  SessionMessageCounts,
  SessionModelUsage,
  SessionUtcQuarterHourMessageCounts,
  SessionUtcQuarterHourTokenUsage,
  SessionToolUsage,
  UsageCivilDays,
  UsageModelMode,
} from "./session-cost-usage.types.js";

export const MAX_LATENCY_MS = 12 * 60 * 60 * 1000;
const MAX_LATENCY_CENTROIDS = 64;
const ERROR_STOP_REASONS = new Set(["error", "aborted", "timeout"]);

type UsageDayKeyFormatter = (date: Date) => string;

type SessionUsageLatencyCentroid = {
  count: number;
  value: number;
};

type SessionUsageLatencyAggregate = {
  centroids: SessionUsageLatencyCentroid[];
  count: number;
  max: number;
  min?: number;
  sum: number;
  timedMs?: number;
  timedTokens?: number;
  timedCost?: number;
};

export type SessionUsageRollupBucket = SessionUsageUntimestampedRollup & {
  timestampMs: number;
  firstTimestampMs?: number;
  lastTimestampMs?: number;
  latency: SessionUsageLatencyAggregate;
};

type SessionUsageUntimestampedRollup = {
  totals: CostUsageTotals;
  messageCounts: SessionMessageCounts;
  tools: Array<{ name: string; count: number }>;
  models: SessionModelUsage[];
};

export type SessionUsageRollupData = {
  buckets: Record<string, SessionUsageRollupBucket>;
  lastUserTimestamp?: number;
  untimestamped: SessionUsageUntimestampedRollup;
};

export type SessionUsageRollupContribution = {
  timestamp?: number;
  role?: "user" | "assistant";
  durationMs?: number;
  provider?: string;
  model?: string;
  stopReason?: string;
  toolNames: string[];
  toolResultCounts: { total: number; errors: number };
  usageTotals?: CostUsageTotals;
  navigated?: boolean;
  userTimestamp?: number;
};

function emptyMessageCounts(): SessionMessageCounts {
  return { total: 0, user: 0, assistant: 0, toolCalls: 0, toolResults: 0, errors: 0 };
}

function createLatencyAggregate(): SessionUsageLatencyAggregate {
  return { centroids: [], count: 0, max: 0, sum: 0 };
}

function compressLatencyCentroids(aggregate: SessionUsageLatencyAggregate): void {
  while (aggregate.centroids.length > MAX_LATENCY_CENTROIDS) {
    aggregate.centroids.sort((a, b) => a.value - b.value);
    let mergeIndex = 0;
    let smallestGap = Number.POSITIVE_INFINITY;
    for (let index = 1; index < aggregate.centroids.length; index += 1) {
      const gap =
        (aggregate.centroids[index]?.value ?? 0) - (aggregate.centroids[index - 1]?.value ?? 0);
      if (gap < smallestGap) {
        smallestGap = gap;
        mergeIndex = index - 1;
      }
    }
    const left = aggregate.centroids[mergeIndex];
    const right = aggregate.centroids[mergeIndex + 1];
    if (!left || !right) {
      break;
    }
    const count = left.count + right.count;
    aggregate.centroids.splice(mergeIndex, 2, {
      count,
      value: (left.value * left.count + right.value * right.count) / count,
    });
  }
}

function addLatencyValue(
  aggregate: SessionUsageLatencyAggregate,
  value: number,
  usage: CostUsageTotals | undefined,
): void {
  const wasEmpty = aggregate.count === 0;
  aggregate.count += 1;
  aggregate.sum += value;
  if (usage && value > 0) {
    aggregate.timedMs = (aggregate.timedMs ?? 0) + value;
    aggregate.timedTokens = (aggregate.timedTokens ?? 0) + usage.totalTokens;
    aggregate.timedCost = (aggregate.timedCost ?? 0) + usage.totalCost;
  }
  aggregate.min = wasEmpty ? value : Math.min(aggregate.min ?? value, value);
  aggregate.max = Math.max(aggregate.max, value);
  aggregate.centroids.push({ count: 1, value });
  compressLatencyCentroids(aggregate);
}

function mergeLatencyAggregate(
  target: SessionUsageLatencyAggregate,
  source: SessionUsageLatencyAggregate,
): void {
  if (source.count === 0) {
    return;
  }
  const targetWasEmpty = target.count === 0;
  const sourceMin = source.min ?? source.max;
  target.count += source.count;
  target.sum += source.sum;
  if (source.timedMs !== undefined) {
    target.timedMs = (target.timedMs ?? 0) + source.timedMs;
    target.timedTokens = (target.timedTokens ?? 0) + (source.timedTokens ?? 0);
    target.timedCost = (target.timedCost ?? 0) + (source.timedCost ?? 0);
  }
  target.min = targetWasEmpty ? sourceMin : Math.min(target.min ?? target.max, sourceMin);
  target.max = Math.max(target.max, source.max);
  target.centroids.push(
    ...source.centroids.map((centroid) => ({ count: centroid.count, value: centroid.value })),
  );
  compressLatencyCentroids(target);
}

function createUntimestampedRollup(): SessionUsageUntimestampedRollup {
  return {
    totals: createEmptyCostUsageTotals(),
    messageCounts: emptyMessageCounts(),
    tools: [],
    models: [],
  };
}

export function createSessionUsageRollupData(): SessionUsageRollupData {
  return { buckets: {}, untimestamped: createUntimestampedRollup() };
}

function mergeTools(
  target: Map<string, number>,
  tools: ReadonlyArray<{ name: string; count: number }>,
): void {
  for (const tool of tools) {
    target.set(tool.name, (target.get(tool.name) ?? 0) + tool.count);
  }
}

function mergeModels(
  target: Map<string, SessionModelUsage>,
  models: SessionModelUsage[],
  mode: "stored" | "exact" = "exact",
): void {
  for (const model of models) {
    const modelRef =
      mode === "exact"
        ? usageModelIdentity(model.provider, model.model)
        : usageModelGroup(model.provider, model.model);
    const existing = target.get(modelRef) ?? {
      provider: model.provider,
      model: model.model,
      count: 0,
      totals: createEmptyCostUsageTotals(),
    };
    existing.count += model.count;
    addCostUsageTotals(existing.totals, model.totals);
    target.set(modelRef, existing);
  }
}

export function storedUsageModels(entries: SessionModelUsage[]) {
  if (entries.length < 2 || !entries.some((entry) => !entry.provider || !entry.model)) {
    return entries;
  }
  const grouped = new Map<string, SessionModelUsage>();
  mergeModels(grouped, entries, "stored");
  return grouped.size === entries.length ? entries : Array.from(grouped.values());
}

export function appendSessionUsageRollupContribution(
  rollup: SessionUsageRollupData,
  contribution: SessionUsageRollupContribution,
  sink?: (contribution: SessionUsageRollupContribution) => void,
): void {
  const timestamp = contribution.timestamp;
  const userTimestamp = contribution.navigated
    ? contribution.userTimestamp
    : rollup.lastUserTimestamp;
  if (!contribution.navigated && contribution.role === "user" && timestamp !== undefined) {
    rollup.lastUserTimestamp = timestamp;
  }
  if (sink) {
    contribution.navigated = true;
    contribution.userTimestamp = userTimestamp;
    sink(contribution);
    return;
  }
  const timedBucket =
    timestamp === undefined
      ? undefined
      : (rollup.buckets[String(timestamp)] ??= {
          timestampMs: timestamp,
          ...createUntimestampedRollup(),
          latency: createLatencyAggregate(),
        });
  const bucket = timedBucket ?? rollup.untimestamped;
  const { messageCounts } = bucket;
  if (contribution.role === "user" || contribution.role === "assistant") {
    messageCounts[contribution.role] += 1;
    messageCounts.total += 1;
  }
  messageCounts.toolCalls += contribution.toolNames.length;
  messageCounts.toolResults += contribution.toolResultCounts.total;
  messageCounts.errors += contribution.toolResultCounts.errors;
  if (contribution.stopReason && ERROR_STOP_REASONS.has(contribution.stopReason)) {
    messageCounts.errors += 1;
  }
  for (const name of contribution.toolNames) {
    const existing = bucket.tools.find((entry) => entry.name === name);
    if (existing) {
      existing.count += 1;
    } else {
      bucket.tools.push({ name, count: 1 });
    }
  }
  if (contribution.usageTotals) {
    addCostUsageTotals(bucket.totals, contribution.usageTotals);
    const { provider, model } = contribution;
    if (provider || model) {
      const modelRef = usageModelIdentity(provider, model);
      let existing = bucket.models.find(
        (entry) => usageModelIdentity(entry.provider, entry.model) === modelRef,
      );
      if (!existing) {
        existing = { provider, model, count: 0, totals: createEmptyCostUsageTotals() };
        bucket.models.push(existing);
      }
      existing.count += 1;
      addCostUsageTotals(existing.totals, contribution.usageTotals);
    }
  }
  if (!timedBucket) {
    return;
  }
  if (contribution.role === "assistant") {
    const latencyMs =
      contribution.durationMs ??
      (userTimestamp !== undefined
        ? Math.max(0, timedBucket.timestampMs - userTimestamp)
        : undefined);
    if (latencyMs !== undefined && Number.isFinite(latencyMs) && latencyMs <= MAX_LATENCY_MS) {
      addLatencyValue(timedBucket.latency, latencyMs, contribution.usageTotals);
    }
  }
}

export function mergeSessionUsageRollupBucket(
  target: SessionUsageRollupBucket,
  source: SessionUsageRollupBucket,
): void {
  addCostUsageTotals(target.totals, source.totals);
  addMessageCounts(target.messageCounts, source.messageCounts);
  const tools = new Map<string, number>();
  mergeTools(tools, target.tools);
  mergeTools(tools, source.tools);
  target.tools = Array.from(tools, ([name, count]) => ({ name, count }));
  const models = new Map<string, SessionModelUsage>();
  mergeModels(models, target.models);
  mergeModels(models, source.models);
  target.models = [...models.values()];
  mergeLatencyAggregate(target.latency, source.latency);
  target.firstTimestampMs = Math.min(
    target.firstTimestampMs ?? target.timestampMs,
    source.firstTimestampMs ?? source.timestampMs,
  );
  target.lastTimestampMs = Math.max(
    target.lastTimestampMs ?? target.timestampMs,
    source.lastTimestampMs ?? source.timestampMs,
  );
}

export function computeLatencyStats(
  aggregate: SessionUsageLatencyAggregate,
): SessionLatencyStats | undefined {
  if (aggregate.count === 0) {
    return undefined;
  }
  const targetCount = Math.ceil(aggregate.count * 0.95);
  let seen = 0;
  let p95Ms = aggregate.max;
  for (const centroid of aggregate.centroids.toSorted((a, b) => a.value - b.value)) {
    seen += centroid.count;
    if (seen >= targetCount) {
      p95Ms = centroid.value;
      break;
    }
  }
  return {
    count: aggregate.count,
    avgMs: aggregate.sum / aggregate.count,
    p95Ms,
    minMs: aggregate.min ?? aggregate.max,
    maxMs: aggregate.max,
    timedMs: aggregate.timedMs,
    timedTokens: aggregate.timedTokens,
    timedCost: aggregate.timedCost,
  };
}

function getUtcQuarterHourBucketKey(date: Date): {
  date: string;
  quarterIndex: number;
} {
  const dateKey = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
  const quarterIndex = Math.floor((date.getUTCHours() * 60 + date.getUTCMinutes()) / 15);
  return { date: dateKey, quarterIndex };
}

function addMessageCounts(target: SessionMessageCounts, source: SessionMessageCounts): void {
  target.total += source.total;
  target.user += source.user;
  target.assistant += source.assistant;
  target.toolCalls += source.toolCalls;
  target.toolResults += source.toolResults;
  target.errors += source.errors;
}

function addQuarterHourTokens(
  target: SessionUtcQuarterHourTokenUsage,
  source: SessionUtcQuarterHourTokenUsage,
): void {
  target.input += source.input;
  target.output += source.output;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.cacheUnmeasuredInput =
    (target.cacheUnmeasuredInput ?? 0) + (source.cacheUnmeasuredInput ?? 0);
  target.totalTokens += source.totalTokens;
  target.totalCost += source.totalCost;
}

function addDailyModelUsage(
  target: SessionDailyModelUsage,
  source: SessionDailyModelUsage,
  preferNamedModel = false,
): void {
  if (preferNamedModel) {
    mergeUsageModelMetadata(target, source, true);
  }
  target.tokens += source.tokens;
  target.cost += source.cost;
  target.count += source.count;
}

function createSummaryModels(mode: UsageModelMode = "grouped") {
  const models = new Map<string, SessionModelUsage>();
  const key = mode === "grouped" ? "stored" : "exact";
  const dailyKey = mode === "exact" ? usageDailyModelIdentity : usageDailyModelGroup;
  const monthly = mode === "monthly" ? new Map<string, SessionModelUsage>() : undefined;
  let month: string | undefined;
  let confirmed: SessionCostSummary["confirmedUnknownNames"];
  function monthRows(rows: SessionModelUsage[], utcDate?: string) {
    if (!monthly) {
      return rows;
    }
    const next = utcDate?.slice(0, 7);
    if (next !== month) {
      monthly.clear();
      month = next;
    }
    return rows.map((row) => {
      const id = usageModelGroup(row.provider, row.model);
      const first = monthly.get(id);
      if (!first) {
        monthly.set(id, row);
        return row;
      }
      return first.provider === row.provider && first.model === row.model
        ? row
        : { ...row, provider: first.provider, model: first.model };
    });
  }
  return {
    get confirmedUnknownNames() {
      return confirmed;
    },
    add(
      rows: SessionModelUsage[],
      utcDate?: string,
      known?: SessionCostSummary["confirmedUnknownNames"],
    ) {
      if (mode === "search" || mode === "monthly") {
        if (known) {
          confirmed = { ...confirmed, ...known };
        }
        for (const row of rows) {
          if (row.count !== 1) {
            continue;
          }
          if (row.provider === "unknown") {
            (confirmed ??= {}).provider = true;
          }
          if (row.model === "unknown") {
            (confirmed ??= {}).model = true;
          }
        }
      }
      const entries = monthRows(rows, utcDate);
      mergeModels(models, entries, key);
      return entries;
    },
    finish(sortByUsage = true) {
      if (!models.size) {
        return undefined;
      }
      const rows = Array.from(models.values());
      if (!sortByUsage || rows.length < 2) {
        return rows;
      }
      if (mode !== "grouped" && rows.some((row) => !row.provider || !row.model)) {
        const groups = new Set(rows.map((row) => usageModelGroup(row.provider, row.model)));
        if (groups.size < rows.length) {
          return rows;
        }
      }
      return rows.toSorted(
        (a, b) =>
          b.totals.totalCost - a.totals.totalCost || b.totals.totalTokens - a.totals.totalTokens,
      );
    },
    daily: createDatedRowsAccumulator<SessionDailyModelUsage>(
      (target, source) =>
        addDailyModelUsage(target, source, mode === "search" || mode === "monthly"),
      {
        key: (row) => dailyKey(row.date, row.provider, row.model),
      },
    ),
  };
}

function buildToolUsage(
  tools: Map<string, number>,
  sortTiesByName = true,
): SessionToolUsage | undefined {
  if (tools.size === 0) {
    return undefined;
  }
  const entries = Array.from(tools, ([name, count]) => ({ name, count })).toSorted(
    (a, b) => b.count - a.count || (sortTiesByName ? a.name.localeCompare(b.name) : 0),
  );
  return {
    totalCalls: entries.reduce((sum, entry) => sum + entry.count, 0),
    uniqueTools: entries.length,
    tools: entries,
  };
}

function createDatedRowsAccumulator<T extends { date: string; quarterIndex?: number }>(
  add: (target: T, source: T) => void,
  options?: {
    key?: (row: T) => string;
    clone?: (row: T) => T;
  },
) {
  const rows = new Map<string, T>();
  const keyOf =
    options?.key ??
    ((row: T) => (row.quarterIndex === undefined ? row.date : `${row.date}:${row.quarterIndex}`));
  const clone = options?.clone ?? ((row: T) => ({ ...row }));
  return {
    add(source: T[] | undefined): void {
      for (const row of source ?? []) {
        const key = keyOf(row);
        const existing = rows.get(key);
        if (existing) {
          add(existing, row);
        } else {
          rows.set(key, clone(row));
        }
      }
    },
    finish(compare?: (left: T, right: T) => number): T[] | undefined {
      return rows.size
        ? Array.from(rows.values()).toSorted(
            compare ??
              ((a, b) =>
                a.date.localeCompare(b.date) || (a.quarterIndex ?? 0) - (b.quarterIndex ?? 0)),
          )
        : undefined;
    },
  };
}

function mergeMessageCountSummaries(
  left: SessionMessageCounts | undefined,
  right: SessionMessageCounts | undefined,
): SessionMessageCounts | undefined {
  if (!left) {
    return right ? { ...right } : undefined;
  }
  const counts = { ...left };
  if (right) {
    addMessageCounts(counts, right);
  }
  return counts;
}

type LatencyFields = Omit<SessionLatencyStats, "p95Ms"> & { p95Ms?: number };

function mergeLatencyStats(
  left: SessionLatencyStats | undefined,
  right: SessionLatencyStats | undefined,
): SessionLatencyStats | undefined;
function mergeLatencyStats(left: LatencyFields, right: LatencyFields): LatencyFields;
function mergeLatencyStats(
  left: LatencyFields | undefined,
  right: LatencyFields | undefined,
): LatencyFields | undefined {
  if (!left && !right) {
    return undefined;
  }
  const leftCount = left?.count ?? 0;
  const rightCount = right?.count ?? 0;
  const count = leftCount + rightCount;
  return {
    count,
    avgMs:
      count > 0 ? ((left?.avgMs ?? 0) * leftCount + (right?.avgMs ?? 0) * rightCount) / count : 0,
    ...(left?.p95Ms === undefined && right?.p95Ms === undefined
      ? {}
      : { p95Ms: Math.max(left?.p95Ms ?? 0, right?.p95Ms ?? 0) }),
    minMs: Math.min(
      left?.minMs ?? Number.POSITIVE_INFINITY,
      right?.minMs ?? Number.POSITIVE_INFINITY,
    ),
    maxMs: Math.max(left?.maxMs ?? 0, right?.maxMs ?? 0),
    timedMs: (left?.timedMs ?? 0) + (right?.timedMs ?? 0) || undefined,
    timedTokens: (left?.timedTokens ?? 0) + (right?.timedTokens ?? 0) || undefined,
    timedCost: (left?.timedCost ?? 0) + (right?.timedCost ?? 0) || undefined,
  };
}

export function createSessionCostSummaryAccumulator(
  identity: Pick<SessionCostSummary, "sessionId" | "sessionFile">,
  modelMode: UsageModelMode = "grouped",
) {
  const target: SessionCostSummary = { ...createEmptyCostUsageTotals(), ...identity };
  const activityDates = new Set<string>();
  const dailyBreakdown = createDatedRowsAccumulator<
    NonNullable<SessionCostSummary["dailyBreakdown"]>[number]
  >(
    (current, row) => {
      addCostUsageTotals(current, row);
      current.tokens += row.tokens;
      current.cost += row.cost;
    },
    { clone: (row) => ({ ...row, ...cloneCostUsageTotals(row) }) },
  );
  const dailyMessageCounts =
    createDatedRowsAccumulator<SessionDailyMessageCounts>(addMessageCounts);
  const quarterMessages =
    createDatedRowsAccumulator<SessionUtcQuarterHourMessageCounts>(addMessageCounts);
  const quarterTokens =
    createDatedRowsAccumulator<SessionUtcQuarterHourTokenUsage>(addQuarterHourTokens);
  const dailyLatency = createDatedRowsAccumulator<SessionDailyLatency>((current, row) => {
    Object.assign(current, mergeLatencyStats(current, row));
  });
  const models = createSummaryModels(modelMode);

  return {
    add(source: SessionCostSummary): void {
      addCostUsageTotals(target, source);
      if (source.computedAt !== undefined) {
        target.computedAt = Math.min(target.computedAt ?? source.computedAt, source.computedAt);
      }
      if (source.staleSince !== undefined) {
        target.staleSince = Math.min(target.staleSince ?? source.staleSince, source.staleSince);
      }
      if (source.refreshing) {
        target.refreshing = true;
      }
      target.firstActivity =
        target.firstActivity === undefined
          ? source.firstActivity
          : source.firstActivity === undefined
            ? target.firstActivity
            : Math.min(target.firstActivity, source.firstActivity);
      target.lastActivity =
        target.lastActivity === undefined
          ? source.lastActivity
          : source.lastActivity === undefined
            ? target.lastActivity
            : Math.max(target.lastActivity, source.lastActivity);
      if (target.firstActivity !== undefined && target.lastActivity !== undefined) {
        target.durationMs = Math.max(0, target.lastActivity - target.firstActivity);
      }
      for (const date of source.activityDates ?? []) {
        activityDates.add(date);
      }
      dailyBreakdown.add(source.dailyBreakdown);
      dailyMessageCounts.add(source.dailyMessageCounts);
      quarterMessages.add(source.utcQuarterHourMessageCounts);
      quarterTokens.add(source.utcQuarterHourTokenUsage);
      dailyLatency.add(source.dailyLatency);
      models.daily.add(source.dailyModelUsage);
      target.messageCounts = mergeMessageCountSummaries(target.messageCounts, source.messageCounts);

      const tools = new Map<string, number>();
      mergeTools(tools, target.toolUsage?.tools ?? []);
      mergeTools(tools, source.toolUsage?.tools ?? []);
      target.toolUsage = buildToolUsage(tools, false);
      models.add(source.modelUsage ?? [], undefined, source.confirmedUnknownNames);
      target.latency = mergeLatencyStats(target.latency, source.latency);
    },
    finish(): SessionCostSummary {
      if (activityDates.size) {
        target.activityDates = Array.from(activityDates).toSorted();
      }
      target.dailyBreakdown = dailyBreakdown.finish();
      target.dailyMessageCounts = dailyMessageCounts.finish();
      target.utcQuarterHourMessageCounts = quarterMessages.finish();
      target.utcQuarterHourTokenUsage = quarterTokens.finish();
      target.dailyLatency = dailyLatency.finish();
      target.modelUsage = models.finish(false);
      if (models.confirmedUnknownNames) {
        target.confirmedUnknownNames = models.confirmedUnknownNames;
      }
      target.dailyModelUsage = models.daily.finish();
      return target;
    },
  };
}

function usageBucketsInRange(
  rollup: SessionUsageRollupData,
  startMs: number,
  endMs: number,
): SessionUsageRollupBucket[] {
  return Object.values(rollup.buckets)
    .filter((bucket) => bucket.timestampMs >= startMs && bucket.timestampMs <= endMs)
    .toSorted((a, b) => a.timestampMs - b.timestampMs);
}

export function buildSessionCostSummaryFromRollup(params: {
  rollup: SessionUsageRollupData;
  modelMode?: UsageModelMode;
  sessionId?: string;
  sessionFile: string;
  startMs: number;
  endMs: number;
  includeUntimestamped: boolean;
  formatDay: UsageDayKeyFormatter;
  civilDays?: UsageCivilDays;
}): SessionCostSummary {
  const totals = createEmptyCostUsageTotals();
  const messageCounts = emptyMessageCounts();
  const tools = new Map<string, number>();
  const models = createSummaryModels(params.modelMode);
  const dailyUsage = new Map<string, CostUsageTotals>();
  const dailyMessages = createDatedRowsAccumulator<SessionDailyMessageCounts>(addMessageCounts);
  const quarterMessages =
    createDatedRowsAccumulator<SessionUtcQuarterHourMessageCounts>(addMessageCounts);
  const quarterTokens =
    createDatedRowsAccumulator<SessionUtcQuarterHourTokenUsage>(addQuarterHourTokens);
  const dailyLatencies = new Map<string, SessionUsageLatencyAggregate>();
  const allLatencies = createLatencyAggregate();
  let firstActivity: number | undefined;
  let lastActivity: number | undefined;

  for (const bucket of usageBucketsInRange(params.rollup, params.startMs, params.endMs)) {
    const date = new Date(bucket.firstTimestampMs ?? bucket.timestampMs);
    const dayKey = params.formatDay(date);
    if (!includesUsageDay(dayKey, params.civilDays)) {
      continue;
    }
    const quarter = getUtcQuarterHourBucketKey(date);
    firstActivity ??= bucket.firstTimestampMs ?? bucket.timestampMs;
    lastActivity = bucket.lastTimestampMs ?? bucket.timestampMs;
    addCostUsageTotals(totals, bucket.totals);
    addMessageCounts(messageCounts, bucket.messageCounts);
    mergeTools(tools, bucket.tools);
    const modelRows = models.add(bucket.models, quarter.date);

    const daily = dailyUsage.get(dayKey) ?? createEmptyCostUsageTotals();
    addCostUsageTotals(daily, bucket.totals);
    dailyUsage.set(dayKey, daily);

    dailyMessages.add([{ date: dayKey, ...bucket.messageCounts }]);
    quarterMessages.add([{ ...quarter, ...bucket.messageCounts }]);
    const { input, output, cacheRead, cacheWrite, cacheUnmeasuredInput, totalTokens, totalCost } =
      bucket.totals;
    quarterTokens.add([
      {
        ...quarter,
        input,
        output,
        cacheRead,
        cacheWrite,
        cacheUnmeasuredInput,
        totalTokens,
        totalCost,
      },
    ]);
    models.daily.add(
      modelRows.map((model) => ({
        date: dayKey,
        provider: model.provider,
        model: model.model,
        tokens: model.totals.totalTokens,
        cost: model.totals.totalCost,
        count: model.count,
      })),
    );

    mergeLatencyAggregate(allLatencies, bucket.latency);
    const dailyLatency = dailyLatencies.get(dayKey) ?? createLatencyAggregate();
    mergeLatencyAggregate(dailyLatency, bucket.latency);
    dailyLatencies.set(dayKey, dailyLatency);
  }
  if (params.includeUntimestamped) {
    addCostUsageTotals(totals, params.rollup.untimestamped.totals);
    addMessageCounts(messageCounts, params.rollup.untimestamped.messageCounts);
    mergeTools(tools, params.rollup.untimestamped.tools);
    models.add(params.rollup.untimestamped.models);
  }

  const dailyLatency = Array.from(dailyLatencies, ([date, aggregate]) => {
    const stats = computeLatencyStats(aggregate);
    if (!stats) {
      return null;
    }
    const { p95Ms: _p95Ms, ...daily } = stats;
    return Object.assign({ date }, daily);
  })
    .filter((entry): entry is SessionDailyLatency => entry !== null)
    .toSorted((a, b) => a.date.localeCompare(b.date));

  return {
    sessionId: params.sessionId,
    sessionFile: params.sessionFile,
    firstActivity,
    lastActivity,
    durationMs:
      firstActivity !== undefined && lastActivity !== undefined
        ? Math.max(0, lastActivity - firstActivity)
        : undefined,
    activityDates: Array.from(dailyUsage.keys()).toSorted(),
    dailyBreakdown: Array.from(dailyUsage, ([date, usage]) =>
      Object.assign({ date, tokens: usage.totalTokens, cost: usage.totalCost }, usage),
    ).toSorted((a, b) => a.date.localeCompare(b.date)),
    dailyMessageCounts: dailyMessages.finish() ?? [],
    utcQuarterHourMessageCounts: quarterMessages.finish(),
    utcQuarterHourTokenUsage: quarterTokens.finish(),
    dailyLatency: dailyLatency.length ? dailyLatency : undefined,
    dailyModelUsage: models.daily.finish((a, b) => a.date.localeCompare(b.date) || b.cost - a.cost),
    messageCounts,
    toolUsage: buildToolUsage(tools),
    modelUsage: models.finish(),
    ...(models.confirmedUnknownNames
      ? { confirmedUnknownNames: models.confirmedUnknownNames }
      : {}),
    latency: computeLatencyStats(allLatencies),
    ...totals,
  };
}

export function addRollupToCostUsageSummary(params: {
  rollup: SessionUsageRollupData;
  startMs: number;
  endMs: number;
  formatDay: UsageDayKeyFormatter;
  civilDays?: UsageCivilDays;
  daily: Map<string, CostUsageTotals>;
  totals: CostUsageTotals;
}): void {
  for (const bucket of usageBucketsInRange(params.rollup, params.startMs, params.endMs)) {
    const dayKey = params.formatDay(new Date(bucket.firstTimestampMs ?? bucket.timestampMs));
    if (!includesUsageDay(dayKey, params.civilDays)) {
      continue;
    }
    const daily = params.daily.get(dayKey) ?? createEmptyCostUsageTotals();
    addCostUsageTotals(daily, bucket.totals);
    params.daily.set(dayKey, daily);
    addCostUsageTotals(params.totals, bucket.totals);
  }
}
