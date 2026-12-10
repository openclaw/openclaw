import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readUsageOverviewBatch } from "../../infra/session-cost-usage-overview-batch.js";
import type {
  UsageOverviewSqlCreator,
  UsageOverviewSqlPageOrder,
  UsageOverviewSqlViewer,
} from "../../infra/session-cost-usage-overview-sql.worker.js";
import type { UsageTotalsColumns } from "../../infra/session-cost-usage-rows.js";
import {
  addCostUsageTotals,
  createEmptyCostUsageTotals,
} from "../../infra/session-cost-usage-totals.js";
import {
  loadUsageOverviewSqlFromCache,
  type UsageOverviewSqlLoad,
  type CostUsageTotals,
  type UsageDailyBucket,
} from "../../infra/session-cost-usage.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { readWithSessionStoreTopology } from "../../sessions/session-row-changes.js";
import type {
  SessionUsageEntry,
  SessionsUsageAggregates,
  SessionUsageCreator,
  UsageFilterOptionCounts,
} from "../../shared/usage-types.js";
import { listGatewayAgentsBasic } from "../agent-list.js";
import type { projectSessionActor } from "../session-identity-projection.js";
import { runUsageAgentTasks } from "./usage-session-loading.js";
import { projectUsageCreator } from "./usage-session-selection.js";

type AgentOverview = Extract<UsageOverviewSqlLoad, { report: unknown }> & { agentId: string };

/** Sums and groups of the unfiltered overview, decided in SQL per agent. */
export type UsageOverviewSqlSummary = {
  usage: Array<NonNullable<SessionUsageEntry["usage"]>>;
  attribution: SessionsUsageAggregates;
  population: number;
  tableTotals: { tokens: number; cost: number; errors: number };
  durationMs: number;
  durationCount: number;
  filterOptionCounts: UsageFilterOptionCounts;
  creatorOptions: Array<SessionUsageCreator & { sessionCount: number }>;
  cachedFiles: number;
  /** Report rows without usage rows yet; their usage is not in the sums. */
  pending: number;
  /** Transcripts queued in the usage refresh of the summed agents. */
  queued: number;
  refreshedAt: number;
  /**
   * Session keys of the table page (`offset` to `offset + limit`), in table order; with a
   * date and a session selection, every row the dates match.
   */
  pageKeys: string[];
  /** Sums and groups over the rows a date selection matches, without a session selection. */
  matched?: Pick<
    UsageOverviewSqlSummary,
    "usage" | "attribution" | "population" | "tableTotals" | "durationMs" | "durationCount"
  >;
};

/**
 * The table page over every agent's page candidates, in table order (`usageOverviewPage`):
 * the row metric, then `updatedAt`, then the session key, in one direction.
 */
function usageOverviewSqlPageKeys(
  agents: readonly AgentOverview[],
  page: UsageOverviewSqlPageOrder & { offset: number; limit: number },
): string[] {
  const rows = new Map<string, { metric: number; updatedAt: number }>();
  for (const agent of agents) {
    for (const row of agent.report.page) {
      rows.set(row.sessionKey, row);
    }
  }
  // A date and a session selection return every row the dates match; the overview pages them
  // by their usage on the selected days.
  if (page.days && page.selected.length > 0) {
    return [...rows.keys()];
  }
  const direction = page.ascending ? -1 : 1;
  return [...rows]
    .toSorted(
      ([leftKey, left], [rightKey, right]) =>
        direction *
        (right.metric - left.metric ||
          right.updatedAt - left.updatedAt ||
          (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0)),
    )
    .slice(page.offset, page.offset + page.limit)
    .map(([key]) => key);
}

/**
 * Every requested agent's overview summed in SQL, with the newest sessions for the page,
 * or `undefined` when one agent's sessions need per-session rows.
 */
export async function loadUsageOverviewSqlAgents(params: {
  config: OpenClawConfig;
  agentId?: string;
  startMs: number;
  endMs: number;
  dayBucket?: UsageDailyBucket;
  grouping: "instance" | "family";
  page: UsageOverviewSqlPageOrder;
  viewer?: UsageOverviewSqlViewer;
  /** Per agent, the stored creator groups whose sessions the overview keeps. */
  creators?: ReadonlyMap<string, string[]>;
}): Promise<AgentOverview[] | undefined> {
  const { viewer, creators, ...request } = params;
  return readWithSessionStoreTopology(async () => {
    const agentIds = params.agentId
      ? [normalizeAgentId(params.agentId)]
      : (await listGatewayAgentsBasic(params.config)).agents.map((agent) =>
          normalizeAgentId(agent.id),
        );
    const loaded = await runUsageAgentTasks(
      agentIds.map((agentId) => async () => {
        return {
          agentId,
          result: await loadUsageOverviewSqlFromCache({
            ...request,
            agentId,
            ...(viewer ? { viewer } : {}),
            ...(creators ? { creators: creators.get(agentId) ?? [] } : {}),
          }),
        };
      }),
    );
    const agents: AgentOverview[] = [];
    for (const { agentId, result } of loaded) {
      if ("refusal" in result) {
        return undefined;
      }
      agents.push({ ...result, agentId });
    }
    return agents;
  });
}

const totalsOf = (
  columns: UsageTotalsColumns,
  missingCostByModel?: Record<string, number>,
): CostUsageTotals => ({
  ...createEmptyCostUsageTotals(),
  input: columns.input,
  output: columns.output,
  cacheRead: columns.cache_read,
  cacheWrite: columns.cache_write,
  totalTokens: columns.total_tokens,
  totalCost: columns.total_cost,
  inputCost: columns.input_cost,
  outputCost: columns.output_cost,
  cacheReadCost: columns.cache_read_cost,
  cacheWriteCost: columns.cache_write_cost,
  missingCostEntries: columns.missing_cost_entries,
  cacheUnmeasuredInput: columns.cache_unmeasured_input,
  ...(missingCostByModel ? { missingCostByModel } : {}),
});

// One projection per stored creator group; groups can share a projected key.
function projectSqlCreator(
  group: UsageOverviewSqlCreator,
  agentId: string,
  creatorKeys: Map<string, SessionUsageCreator>,
  profiles: Parameters<typeof projectSessionActor>[1],
  config: OpenClawConfig,
): SessionUsageCreator {
  const id = JSON.stringify([group.actor, group.channel, group.accountId]);
  let creator = creatorKeys.get(id);
  if (!creator) {
    // projectUsageCreator reads only `createdActor` and external delivery, which carry
    // the stored entry's actor, channel, and account as the worker decoded them.
    const entry = {
      ...(group.actor ? { createdActor: JSON.parse(group.actor) } : {}),
      ...(group.channel
        ? {
            delivery: {
              kind: "external",
              context: { channel: group.channel },
              origin: group.accountId ? { accountId: group.accountId } : {},
            },
          }
        : {}),
    } as SessionEntry; // SAFETY: only the creator fields above are read.
    creator = projectUsageCreator(
      {
        key: "",
        agentId,
        sessionId: "",
        sessionFile: "",
        instances: [],
        updatedAt: 0,
        storeEntry: entry,
      },
      profiles,
      config,
    );
    creatorKeys.set(id, creator);
  }
  return creator;
}

/** Stored creator groups of each agent whose projected creator key is `creatorKey`. */
export function usageOverviewSqlCreatorGroups(
  agents: readonly AgentOverview[],
  creatorKey: string,
  config: OpenClawConfig,
): Map<string, string[]> {
  const profiles: Parameters<typeof projectSessionActor>[1] = new Map();
  return new Map(
    agents.map((agent) => {
      const creatorKeys = new Map<string, SessionUsageCreator>();
      return [
        agent.agentId,
        agent.report.creators
          .filter(
            (group) =>
              projectSqlCreator(group, agent.agentId, creatorKeys, profiles, config).key ===
              creatorKey,
          )
          .map((group) => JSON.stringify([group.actor, group.channel, group.accountId])),
      ];
    }),
  );
}

/**
 * Combine per-agent SQL overviews. Creators project once per distinct stored actor,
 * channel, and account, the inputs `projectUsageCreator` reads.
 */
export function summarizeUsageOverviewSql(params: {
  agents: readonly AgentOverview[];
  config: OpenClawConfig;
  page: UsageOverviewSqlPageOrder & { offset: number; limit: number };
}): UsageOverviewSqlSummary {
  const profiles: Parameters<typeof projectSessionActor>[1] = new Map();
  // Maps, so option names such as `constructor` never meet inherited properties.
  const counts = {
    agent: new Map<string, number>(),
    channel: new Map<string, number>(),
    provider: new Map<string, number>(),
    model: new Map<string, number>(),
    tool: new Map<string, number>(),
  };
  const count = (map: Map<string, number>, key: string, sessions: number) =>
    map.set(key, (map.get(key) ?? 0) + sessions);
  const summary: UsageOverviewSqlSummary = {
    usage: [],
    attribution: {
      sessionCount: 0,
      messages: { total: 0, user: 0, assistant: 0, toolCalls: 0, toolResults: 0, errors: 0 },
      tools: { totalCalls: 0, uniqueTools: 0, tools: [] },
      byModel: [],
      byProvider: [],
      byAgent: [],
      byChannel: [],
      byCreator: [],
      daily: [],
    },
    population: 0,
    tableTotals: { tokens: 0, cost: 0, errors: 0 },
    durationMs: 0,
    durationCount: 0,
    filterOptionCounts: { agent: {}, channel: {}, provider: {}, model: {}, tool: {} },
    creatorOptions: [],
    cachedFiles: 0,
    pending: 0,
    queued: 0,
    refreshedAt: 0,
    pageKeys: usageOverviewSqlPageKeys(params.agents, params.page),
  };
  const { attribution } = summary;
  let longest = 0;
  const creatorOptions = new Map<string, SessionUsageCreator & { sessionCount: number }>();
  // Groups enter in order of their newest session, as rows sorted newest first add them.
  const channels: Array<{ latest: number; channel: string; totals: CostUsageTotals }> = [];
  const creatorGroups: Array<{ latest: number; creator: SessionUsageCreator; sessions: number }> =
    [];
  // An agent enters with its newest session, as rows sorted newest first add agents.
  const newest = (agent: AgentOverview) =>
    Math.max(0, ...agent.report.creators.map((creator) => creator.latest));
  const agents = params.agents.toSorted((left, right) => newest(right) - newest(left));
  for (const agent of agents) {
    const { report } = agent;
    const usage = agent.aggregate && readUsageOverviewBatch(agent.aggregate)[0];
    if (usage) {
      summary.usage.push(usage);
      attribution.byAgent.push({ agentId: agent.agentId, totals: usage });
    }
    summary.population += report.population;
    summary.cachedFiles += report.instances;
    summary.pending += report.pending;
    summary.queued += agent.queued;
    summary.refreshedAt = Math.max(summary.refreshedAt, report.refreshedAt);
    summary.tableTotals.tokens += report.tableTotals.tokens;
    summary.tableTotals.cost += report.tableTotals.cost;
    summary.tableTotals.errors += report.tableTotals.errors;
    summary.durationMs += report.durationMs;
    summary.durationCount += report.durationCount;
    attribution.sessionCount! += report.counted;
    longest = Math.max(longest, report.longestDurationMs);
    if (report.population > 0) {
      count(counts.agent, agent.agentId, report.population);
    }
    for (const { channel, sessions, totals, latest, missing } of report.channels) {
      count(counts.channel, channel, sessions);
      if (totals) {
        channels.push({ latest, channel, totals: totalsOf(totals, missing) });
      }
    }
    for (const key of ["provider", "model", "tool"] as const) {
      for (const { value, sessions } of report.filters[key]) {
        count(counts[key], value, sessions);
      }
    }
    const creatorKeys = new Map<string, SessionUsageCreator>();
    const creatorOf = (group: UsageOverviewSqlCreator) =>
      projectSqlCreator(group, agent.agentId, creatorKeys, profiles, params.config);
    type CreatorAggregate = NonNullable<SessionsUsageAggregates["byCreator"]>[number];
    const byCreator = new Map<string, CreatorAggregate>();
    const creatorAggregate = (creator: SessionUsageCreator) => {
      let found = byCreator.get(creator.key);
      if (!found) {
        found = {
          key: creator.key,
          ...(creator.actor ? { actor: creator.actor } : {}),
          totals: createEmptyCostUsageTotals(),
          sessionCount: 0,
          daily: [],
          sessionActivity: [],
        };
        byCreator.set(creator.key, found);
      }
      return found;
    };
    for (const group of report.creators) {
      const creator = creatorOf(group);
      creatorGroups.push({ latest: group.latest, creator, sessions: group.sessions });
      if (group.totals) {
        const aggregate = creatorAggregate(creator);
        aggregate.sessionCount += group.counted;
        addCostUsageTotals(aggregate.totals, totalsOf(group.totals, group.missing));
      }
    }
    for (const day of report.creatorDays) {
      creatorAggregate(creatorOf(day)).daily.push({
        date: agent.dates[day.day]!,
        ...totalsOf(day.totals, day.missing),
      });
    }
    for (const activity of report.creatorActivity) {
      creatorAggregate(creatorOf(activity)).sessionActivity.push({
        dates: activity.days
          ? activity.days.split(",").map((day) => agent.dates[Number(day)]!)
          : [],
        sessionCount: activity.sessions,
      });
    }
    attribution.byCreator!.push(...byCreator.values());
  }
  for (const { channel, totals } of channels.toSorted(
    (left, right) => right.latest - left.latest,
  )) {
    attribution.byChannel.push({ channel, totals });
  }
  for (const { creator, sessions } of creatorGroups.toSorted(
    (left, right) => right.latest - left.latest,
  )) {
    const option = creatorOptions.get(creator.key);
    creatorOptions.set(creator.key, {
      key: creator.key,
      actor: creator.actor,
      sessionCount: (option?.sessionCount ?? 0) + sessions,
    });
  }
  if (longest > 0) {
    attribution.longestSessionDurationMs = longest;
  }
  summary.creatorOptions = [...creatorOptions.values()];
  summary.filterOptionCounts = {
    agent: Object.fromEntries(counts.agent),
    channel: Object.fromEntries(counts.channel),
    provider: Object.fromEntries(counts.provider),
    model: Object.fromEntries(counts.model),
    tool: Object.fromEntries(counts.tool),
  };
  const { days, ...wholePage } = params.page;
  if (days && params.page.selected.length === 0) {
    const matched = summarizeUsageOverviewSql({
      ...params,
      page: wholePage,
      agents: params.agents.map(({ matchedAggregate, aggregate: _aggregate, ...agent }) => ({
        ...agent,
        ...(matchedAggregate ? { aggregate: matchedAggregate } : {}),
        report: { ...agent.report, ...agent.report.matched },
      })),
    });
    summary.matched = {
      usage: matched.usage,
      attribution: matched.attribution,
      population: matched.population,
      tableTotals: matched.tableTotals,
      durationMs: matched.durationMs,
      durationCount: matched.durationCount,
    };
  }
  return summary;
}
