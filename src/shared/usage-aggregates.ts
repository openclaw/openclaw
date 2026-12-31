import {
  addCostUsageTotals,
  createEmptyCostUsageTotals,
} from "../infra/session-cost-usage-totals.js";
import type {
  CostUsageTotals,
  SessionDailyLatency,
  SessionDailyModelUsage,
  SessionLatencyStats,
  SessionModelUsage,
} from "../infra/session-cost-usage.types.js";
import type { SessionUsageEntry, SessionsUsageAggregates } from "./usage-types.js";

export const UNKNOWN_USAGE_CREATOR_KEY = '["unknown"]';

type LatencyAccumulator = {
  count: number;
  sum: number;
  min: number;
  max: number;
  p95Max: number;
  timedMs: number;
  timedTokens: number;
  timedCost: number;
};

type CreatorUsage = NonNullable<SessionsUsageAggregates["byCreator"]>[number];
type CreatorAccumulator = Omit<CreatorUsage, "daily" | "sessionActivity"> & {
  daily: Map<string, CostUsageTotals>;
  sessionActivity: Map<string, CreatorUsage["sessionActivity"][number]>;
};

const modelIdentities = new Map<string | undefined, Map<string | undefined, string>>();

export function usageModelIdentity(provider?: string, model?: string): string {
  if (provider === undefined && model === undefined) {
    return usageModelIdentity("unknown", "unknown");
  }
  let models = modelIdentities.get(provider);
  if (!models) {
    models = new Map();
    modelIdentities.set(provider, models);
  }
  let identity = models.get(model);
  if (identity === undefined) {
    identity = JSON.stringify([provider, model]);
    models.set(model, identity);
  }
  return identity;
}

export function usageDailyModelIdentity(date: string, provider?: string, model?: string): string {
  return `[${JSON.stringify(date)},${usageModelIdentity(provider, model).slice(1)}`;
}

export function usageModelGroup(provider = "unknown", model = "unknown"): string {
  return usageModelIdentity(provider, model);
}

export function usageDailyModelGroup(
  date: string,
  provider = "unknown",
  model = "unknown",
): string {
  return usageDailyModelIdentity(date, provider, model);
}

function sessionActivityDates(usage: NonNullable<SessionUsageEntry["usage"]>): string[] {
  const activity = usage.activityDates ?? [];
  const extra = [
    ...(usage.dailyBreakdown ?? []).map(({ date }) => date),
    ...(usage.dailyMessageCounts ?? []).map(({ date }) => date),
  ];
  const known = new Set(activity);
  if (
    extra.every((date) => known.has(date)) &&
    activity.every((date, i) => i === 0 || activity[i - 1]! < date)
  ) {
    return activity;
  }
  return [...new Set([...activity, ...extra])].toSorted();
}

function createLatencyAccumulator(): LatencyAccumulator {
  return {
    count: 0,
    sum: 0,
    min: Number.POSITIVE_INFINITY,
    max: 0,
    p95Max: 0,
    timedMs: 0,
    timedTokens: 0,
    timedCost: 0,
  };
}

function mergeLatency(
  target: LatencyAccumulator,
  source: SessionLatencyStats | SessionDailyLatency,
): void {
  target.count += source.count;
  target.sum += source.avgMs * source.count;
  target.timedMs += source.timedMs ?? 0;
  target.timedTokens += source.timedTokens ?? 0;
  target.timedCost += source.timedCost ?? 0;
  target.min = Math.min(target.min, source.minMs);
  target.max = Math.max(target.max, source.maxMs);
  if (source.p95Ms !== undefined) {
    target.p95Max = Math.max(target.p95Max, source.p95Ms);
  }
}

function summarizeLatency(value: LatencyAccumulator): Omit<SessionLatencyStats, "p95Ms"> {
  return {
    count: value.count,
    avgMs: value.count ? value.sum / value.count : 0,
    minMs: value.min === Number.POSITIVE_INFINITY ? 0 : value.min,
    maxMs: value.max,
    timedMs: value.timedMs || undefined,
    timedTokens: value.timedTokens || undefined,
    timedCost: value.timedCost || undefined,
  };
}

export function mergeUsageModelMetadata(
  target: Pick<SessionModelUsage, "provider" | "model">,
  source: Pick<SessionModelUsage, "provider" | "model">,
  preferNamedModel = false,
) {
  const fields = (row: typeof target) =>
    Number(row.provider !== undefined) + Number(row.model !== undefined);
  const difference = fields(source) - fields(target);
  if (
    difference > 0 ||
    (preferNamedModel &&
      difference === 0 &&
      target.model === undefined &&
      source.model !== undefined)
  ) {
    target.provider = source.provider;
    target.model = source.model;
  }
}

function mergeModelUsage(
  map: Map<string, SessionModelUsage>,
  key: string,
  entry: SessionModelUsage,
  model: SessionModelUsage["model"],
  labels: "first" | "recorded" | "grouped" = "grouped",
): void {
  const existing = map.get(key) ?? {
    provider: entry.provider,
    model,
    count: 0,
    totals: createEmptyCostUsageTotals(),
  };
  if (labels !== "first") {
    mergeUsageModelMetadata(existing, { provider: entry.provider, model }, labels === "recorded");
  }
  existing.count += entry.count;
  addCostUsageTotals(existing.totals, entry.totals);
  map.set(key, existing);
}

function mergeGroupedTotals(
  map: Map<string, CostUsageTotals>,
  key: string | undefined,
  usage: CostUsageTotals,
): void {
  if (!key) {
    return;
  }
  const totals = map.get(key) ?? createEmptyCostUsageTotals();
  addCostUsageTotals(totals, usage);
  map.set(key, totals);
}

function compareModelUsage(left: SessionModelUsage, right: SessionModelUsage): number {
  return (
    right.totals.totalCost - left.totals.totalCost ||
    right.totals.totalTokens - left.totals.totalTokens
  );
}

export function groupSessionModelUsage(entries: SessionModelUsage[], labels: "first" | "grouped") {
  if (entries.length < 2 || !entries.some((entry) => !entry.provider || !entry.model)) {
    return entries;
  }
  const models = new Map<string, SessionModelUsage>();
  for (const entry of entries) {
    mergeModelUsage(
      models,
      usageModelGroup(entry.provider, entry.model),
      entry,
      entry.model,
      labels,
    );
  }
  return models.size === entries.length
    ? entries
    : Array.from(models.values()).toSorted(compareModelUsage);
}

export function createUsageAggregateAccumulator(
  messageDays?: ReadonlySet<string>,
  modelRows: "recorded" | "grouped" = "recorded",
) {
  const totals = createEmptyCostUsageTotals();
  const messages = { total: 0, user: 0, assistant: 0, toolCalls: 0, toolResults: 0, errors: 0 };
  const tools = new Map<string, number>();
  const models = new Map<string, SessionModelUsage>();
  const providers = new Map<string, SessionModelUsage>();
  const agents = new Map<string, CostUsageTotals>();
  const channels = new Map<string, CostUsageTotals>();
  const creators = new Map<string, CreatorAccumulator>();
  const days = new Map<string, SessionsUsageAggregates["daily"][number]>();
  const costDays = new Map<string, CostUsageTotals>();
  const dailyLatency = new Map<string, LatencyAccumulator>();
  const dailyModels = new Map<string, SessionDailyModelUsage>();
  const latency = createLatencyAccumulator();
  let sessionCount = 0;
  let longestSessionDurationMs = 0;

  function getDay(date: string) {
    let day = days.get(date);
    if (!day) {
      day = { date, tokens: 0, cost: 0, messages: 0, toolCalls: 0, errors: 0 };
      days.set(date, day);
    }
    return day;
  }

  function addModelDays(
    usage: Pick<NonNullable<SessionUsageEntry["usage"]>, "dailyModelUsage"> | null,
  ) {
    for (const day of usage?.dailyModelUsage ?? []) {
      const key = usageDailyModelGroup(day.date, day.provider, day.model);
      const existing: SessionDailyModelUsage = dailyModels.get(key) ?? {
        date: day.date,
        provider: day.provider,
        model: day.model,
        tokens: 0,
        cost: 0,
        count: 0,
      };
      mergeUsageModelMetadata(existing, day, modelRows === "recorded");
      existing.tokens += day.tokens;
      existing.cost += day.cost;
      existing.count += day.count;
      dailyModels.set(key, existing);
    }
  }

  function addCalendar(usage: SessionUsageEntry["usage"]) {
    for (const day of usage?.dailyBreakdown ?? []) {
      mergeGroupedTotals(costDays, day.date, day);
    }
    addModelDays(usage);
  }

  function totalsForDays(selectedDays: ReadonlySet<string>) {
    const selected = createEmptyCostUsageTotals();
    for (const [date, day] of costDays) {
      if (selectedDays.has(date)) {
        addCostUsageTotals(selected, day);
      }
    }
    return selected;
  }

  function add(
    row: Pick<SessionUsageEntry, "usage" | "agentId" | "channel" | "createdActor" | "creatorKey">,
  ) {
    if (!row.usage) {
      return;
    }
    addUsage(row.usage);
    addAttribution(row);
  }

  function addMessages(counts: SessionsUsageAggregates["messages"]) {
    messages.total += counts.total;
    messages.user += counts.user;
    messages.assistant += counts.assistant;
    messages.toolCalls += counts.toolCalls;
    messages.toolResults += counts.toolResults;
    messages.errors += counts.errors;
  }

  function addUsage(usage: NonNullable<SessionUsageEntry["usage"]>) {
    addCostUsageTotals(totals, usage);
    if (usage.messageCounts && (!messageDays?.size || !usage.dailyMessageCounts)) {
      addMessages(usage.messageCounts);
    }
    for (const tool of usage.toolUsage?.tools ?? []) {
      tools.set(tool.name, (tools.get(tool.name) ?? 0) + tool.count);
    }
    const entries = usage.modelUsage ?? [];
    for (const entry of modelRows === "recorded"
      ? entries
      : groupSessionModelUsage(entries, modelRows)) {
      mergeModelUsage(
        models,
        usageModelGroup(entry.provider, entry.model),
        entry,
        entry.model,
        modelRows,
      );
      mergeModelUsage(providers, entry.provider ?? "unknown", entry, undefined);
    }
    if (usage.latency && usage.latency.count > 0) {
      mergeLatency(latency, usage.latency);
    }
    for (const day of usage.dailyLatency ?? []) {
      const existing = dailyLatency.get(day.date) ?? createLatencyAccumulator();
      mergeLatency(existing, day);
      dailyLatency.set(day.date, existing);
    }
    for (const day of usage.dailyBreakdown ?? []) {
      const existing = getDay(day.date);
      existing.tokens += day.tokens;
      existing.cost += day.cost;
      mergeGroupedTotals(costDays, day.date, day);
    }
    for (const day of usage.dailyMessageCounts ?? []) {
      const existing = getDay(day.date);
      if (messageDays?.has(day.date)) {
        addMessages(day);
      }
      existing.messages += day.total;
      existing.toolCalls += day.toolCalls;
      existing.errors += day.errors;
    }
    addModelDays(usage);
  }

  function addAttribution({
    usage,
    agentId,
    channel,
    createdActor,
    creatorKey = UNKNOWN_USAGE_CREATOR_KEY,
  }: Pick<SessionUsageEntry, "usage" | "agentId" | "channel" | "createdActor" | "creatorKey">) {
    if (!usage) {
      return;
    }
    longestSessionDurationMs = Math.max(longestSessionDurationMs, usage.durationMs ?? 0);
    const countedSession =
      usage.firstActivity !== undefined || (usage.messageCounts?.total ?? 0) > 0;
    if (countedSession) {
      sessionCount += 1;
    }
    mergeGroupedTotals(agents, agentId, usage);
    mergeGroupedTotals(channels, channel, usage);
    const creator = creators.get(creatorKey) ?? {
      key: creatorKey,
      ...(createdActor ? { actor: createdActor } : {}),
      totals: createEmptyCostUsageTotals(),
      sessionCount: 0,
      daily: new Map<string, CostUsageTotals>(),
      sessionActivity: new Map<string, CreatorUsage["sessionActivity"][number]>(),
    };
    addCostUsageTotals(creator.totals, usage);
    if (countedSession) {
      creator.sessionCount += 1;
      const dates = sessionActivityDates(usage);
      const key = JSON.stringify(dates);
      const activity = creator.sessionActivity.get(key) ?? { dates, sessionCount: 0 };
      activity.sessionCount += 1;
      creator.sessionActivity.set(key, activity);
    }
    creators.set(creatorKey, creator);
    for (const day of usage.dailyBreakdown ?? []) {
      mergeGroupedTotals(creator.daily, day.date, day);
    }
  }

  function merge(source: { totals: CostUsageTotals; aggregates: SessionsUsageAggregates }) {
    const { aggregates } = source;
    addCostUsageTotals(totals, source.totals);
    sessionCount += aggregates.sessionCount ?? 0;
    longestSessionDurationMs = Math.max(
      longestSessionDurationMs,
      aggregates.longestSessionDurationMs ?? 0,
    );
    addMessages(aggregates.messages);
    for (const tool of aggregates.tools.tools) {
      tools.set(tool.name, (tools.get(tool.name) ?? 0) + tool.count);
    }
    for (const entry of aggregates.byModel) {
      mergeModelUsage(
        models,
        usageModelGroup(entry.provider, entry.model),
        entry,
        entry.model,
        modelRows,
      );
    }
    for (const entry of aggregates.byProvider) {
      mergeModelUsage(providers, entry.provider ?? "unknown", entry, undefined);
    }
    for (const entry of aggregates.byAgent) {
      mergeGroupedTotals(agents, entry.agentId, entry.totals);
    }
    for (const entry of aggregates.byChannel) {
      mergeGroupedTotals(channels, entry.channel, entry.totals);
    }
    for (const entry of aggregates.byCreator ?? []) {
      const creator = creators.get(entry.key) ?? {
        key: entry.key,
        ...(entry.actor ? { actor: entry.actor } : {}),
        totals: createEmptyCostUsageTotals(),
        sessionCount: 0,
        daily: new Map<string, CostUsageTotals>(),
        sessionActivity: new Map<string, CreatorUsage["sessionActivity"][number]>(),
      };
      addCostUsageTotals(creator.totals, entry.totals);
      creator.sessionCount += entry.sessionCount;
      for (const day of entry.daily) {
        mergeGroupedTotals(creator.daily, day.date, day);
      }
      for (const activity of entry.sessionActivity) {
        const key = JSON.stringify(activity.dates);
        const current = creator.sessionActivity.get(key) ?? {
          dates: activity.dates,
          sessionCount: 0,
        };
        current.sessionCount += activity.sessionCount;
        creator.sessionActivity.set(key, current);
      }
      creators.set(entry.key, creator);
    }
    for (const day of aggregates.daily) {
      const target = getDay(day.date);
      target.tokens += day.tokens;
      target.cost += day.cost;
      target.messages += day.messages;
      target.toolCalls += day.toolCalls;
      target.errors += day.errors;
    }
    for (const day of aggregates.costDaily ?? []) {
      mergeGroupedTotals(costDays, day.date, day);
    }
    if (aggregates.latency) {
      mergeLatency(latency, aggregates.latency);
    }
    for (const day of aggregates.dailyLatency ?? []) {
      const current = dailyLatency.get(day.date) ?? createLatencyAccumulator();
      mergeLatency(current, day);
      dailyLatency.set(day.date, current);
    }
    addModelDays({ dailyModelUsage: aggregates.modelDaily });
  }

  /* oxlint-disable unicorn/no-array-sort -- Every sorted array is freshly materialized here and exclusively owned until return. */
  function finish(): SessionsUsageAggregates {
    const toolEntries = Array.from(tools, ([name, count]) => ({ name, count })).sort(
      (a, b) => b.count - a.count,
    );
    return {
      sessionCount,
      ...(longestSessionDurationMs > 0 ? { longestSessionDurationMs } : {}),
      messages,
      tools: {
        totalCalls: toolEntries.reduce((sum, { count }) => sum + count, 0),
        uniqueTools: tools.size,
        tools: toolEntries,
      },
      byModel: Array.from(models.values()).sort(compareModelUsage),
      byProvider: Array.from(providers.values()).sort(compareModelUsage),
      byAgent: Array.from(agents, ([agentId, groupTotals]) => ({
        agentId,
        totals: groupTotals,
      })).sort((a, b) => b.totals.totalCost - a.totals.totalCost),
      byChannel: Array.from(channels, ([channel, groupTotals]) => ({
        channel,
        totals: groupTotals,
      })).sort((a, b) => b.totals.totalCost - a.totals.totalCost),
      byCreator: Array.from(creators.values(), ({ daily, sessionActivity, ...creator }) => ({
        ...creator,
        daily: Array.from(daily, ([date, dayTotals]) => ({ date, ...dayTotals })).sort((a, b) =>
          a.date.localeCompare(b.date),
        ),
        sessionActivity: Array.from(sessionActivity.values()).sort((a, b) =>
          a.dates.join(",").localeCompare(b.dates.join(",")),
        ),
      })).sort(
        (a, b) =>
          b.totals.totalCost - a.totals.totalCost ||
          b.totals.totalTokens - a.totals.totalTokens ||
          a.key.localeCompare(b.key),
      ),
      costDaily: Array.from(costDays, ([date, groupTotals]) => ({
        date,
        ...groupTotals,
      })).sort((a, b) => a.date.localeCompare(b.date)),
      latency:
        latency.count > 0 ? { ...summarizeLatency(latency), p95Ms: latency.p95Max } : undefined,
      dailyLatency: Array.from(dailyLatency, ([date, value]) => ({
        date,
        ...summarizeLatency(value),
      })).sort((a, b) => a.date.localeCompare(b.date)),
      modelDaily: Array.from(dailyModels.values()).sort(
        (a, b) => a.date.localeCompare(b.date) || b.cost - a.cost,
      ),
      daily: Array.from(days.values()).sort((a, b) => a.date.localeCompare(b.date)),
    };
  }
  /* oxlint-enable unicorn/no-array-sort */

  return { totals, totalsForDays, add, addUsage, addCalendar, merge, finish };
}
