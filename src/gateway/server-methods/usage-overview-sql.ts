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
import { rankUsageOverviewPageRows, usageOverviewRowKey } from "../../shared/usage-overview.js";
import type {
  SessionUsageEntry,
  SessionsUsageAggregates,
  SessionsUsageOverview,
  SessionUsageCreator,
  UsageFilterOptionCounts,
  UsageCreatorModelCheck,
} from "../../shared/usage-types.js";
import { listGatewayAgentsBasic } from "../agent-list.js";
import type { SessionActorProfileIdentity } from "../session-identity-projection.js";
import { resolveGatewaySessionDisplayName } from "../session-utils-display.js";
import { runUsageAgentTasks } from "./usage-session-loading.js";
import { projectUsageCreator, type UsageSessionSelection } from "./usage-session-selection.js";

type AgentOverview = Extract<UsageOverviewSqlLoad, { report: unknown }> & { agentId: string };

export type UsageOverviewSqlSummary = {
  creatorModelUsage?: SessionsUsageOverview["creatorModelUsage"];
  creatorModelChecks?: UsageCreatorModelCheck[];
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

function usageOverviewSqlPageKeys(
  agents: readonly AgentOverview[],
  page: UsageOverviewSqlPageOrder & { offset: number; limit: number },
): string[] {
  const rows = new Map<string, { metric: number; updatedAt: number; sessionKey: string }>();
  for (const agent of agents) {
    for (const row of agent.report.page) {
      rows.set(usageOverviewRowKey({ agentId: agent.agentId, key: row.sessionKey }), row);
    }
  }
  return rankUsageOverviewPageRows(rows, page);
}

export async function loadUsageOverviewSqlAgents({
  beginStoreRead,
  ...params
}: {
  beginStoreRead?: () => void;
  config: OpenClawConfig;
  agentId?: string;
  startMs: number;
  endMs: number;
  dayBucket?: UsageDailyBucket;
  grouping: "instance" | "family";
  page: UsageOverviewSqlPageOrder;
  viewer?: UsageOverviewSqlViewer;
  creatorKeys?: string[];
  includeUntimestamped?: boolean;
}): Promise<AgentOverview[] | undefined> {
  return readWithSessionStoreTopology(async () => {
    beginStoreRead?.();
    const agentIds = params.agentId
      ? [normalizeAgentId(params.agentId)]
      : (await listGatewayAgentsBasic(params.config)).agents.map((agent) =>
          normalizeAgentId(agent.id),
        );
    const loaded = await runUsageAgentTasks(
      agentIds.map((agentId) => async () => {
        return {
          agentId,
          result: await loadUsageOverviewSqlFromCache({ ...params, agentId }),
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
    if (!params.page.creatorsOnly && !agents.some(({ report }) => report.requiresSqlTotals)) {
      let modelOnly = false;
      let providerOnly = false;
      for (const { aggregate } of agents) {
        if (!aggregate?.strings.includes("unknown")) {
          continue;
        }
        for (const row of readUsageOverviewBatch(aggregate)[0]?.modelUsage ?? []) {
          modelOnly ||= row.model === "unknown" && row.provider === undefined;
          providerOnly ||= row.provider === "unknown" && row.model === undefined;
          if (modelOnly && providerOnly) {
            return undefined;
          }
        }
      }
    }
    return agents;
  });
}

export function selectUsageOverviewSqlSessions(params: {
  agents: readonly AgentOverview[];
  grouping: "instance" | "family";
  keeps: (agentId: string, sessionKey: string) => boolean;
}): UsageSessionSelection[] {
  const selected: UsageSessionSelection[] = [];
  for (const { agentId, report } of params.agents) {
    const files = new Map(report.page.map((row) => [row.sessionId, row.sessionFile]));
    const seen = new Set<string>();
    for (const row of report.page) {
      if (seen.has(row.sessionKey) || !params.keeps(agentId, row.sessionKey)) {
        continue;
      }
      seen.add(row.sessionKey);
      const owned = report.entries[row.sessionKey];
      if (!owned) {
        const instance = { sessionId: row.sessionId, sessionFile: row.sessionFile };
        selected.push({
          key: row.sessionKey,
          agentId,
          ...instance,
          instances: [instance],
          updatedAt: row.mtimeMs,
          scope: "instance",
          creatorEntry: row.historyOwnerKey
            ? report.entries[row.historyOwnerKey]?.entry
            : undefined,
        });
        continue;
      }
      const { entry, sessionFile } = owned;
      const current = { sessionId: entry.sessionId, sessionFile };
      const base = {
        key: row.sessionKey,
        agentId,
        ...current,
        label: resolveGatewaySessionDisplayName(row.sessionKey, entry),
        updatedAt: entry.updatedAt ?? row.mtimeMs,
        storeEntry: entry,
        hasContextWeight: owned.hasContext,
      };
      const includedSessionIds = report.families?.[row.sessionKey];
      selected.push(
        params.grouping === "family" && includedSessionIds
          ? {
              ...base,
              instances: includedSessionIds.flatMap((sessionId) => {
                const known = new Map([[entry.sessionId, current]]).get(sessionId);
                const file = files.get(sessionId);
                return known ? [known] : file ? [{ sessionId, sessionFile: file }] : [];
              }),
              scope: "family",
              sessionFamilyKey: entry.usageFamilyKey ?? row.sessionKey,
              currentSessionId: entry.sessionId,
              includedSessionIds,
            }
          : { ...base, instances: [current] },
      );
    }
  }
  return selected.toSorted((left, right) => right.updatedAt - left.updatedAt);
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

function projectSqlCreator(
  group: UsageOverviewSqlCreator,
  agentId: string,
  creatorKeys: Map<string, SessionUsageCreator>,
  profiles: Map<string, SessionActorProfileIdentity | undefined>,
  config: OpenClawConfig,
): SessionUsageCreator {
  const id = JSON.stringify([group.actor, group.channel, group.accountId]);
  let creator = creatorKeys.get(id);
  if (!creator) {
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

export function summarizeUsageOverviewSql(params: {
  agents: readonly AgentOverview[];
  config: OpenClawConfig;
  page: UsageOverviewSqlPageOrder & { offset: number; limit: number };
}): UsageOverviewSqlSummary {
  const profiles = new Map<string, SessionActorProfileIdentity | undefined>();
  const modelTokens = params.page.creatorModel ? new Map<string, number>() : undefined;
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
  const channels: Array<{ latest: number; channel: string; totals: CostUsageTotals }> = [];
  const creatorGroups: Array<{ latest: number; creator: SessionUsageCreator; sessions: number }> =
    [];
  const newest = (agent: AgentOverview) =>
    Math.max(0, ...agent.report.creators.map((creator) => creator.latest));
  const agents = params.agents.toSorted((left, right) => newest(right) - newest(left));
  for (const agent of agents) {
    const { report } = agent;
    const usage = agent.aggregate && readUsageOverviewBatch(agent.aggregate)[0];
    if (usage) {
      summary.usage.push(usage);
    }
    if (usage || report.creators.some((creator) => creator.totals !== null)) {
      attribution.byAgent.push({
        agentId: agent.agentId,
        totals: usage ?? createEmptyCostUsageTotals(),
      });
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
    if (modelTokens) {
      for (const group of report.creatorModelChecks ?? []) {
        (summary.creatorModelChecks ??= []).push({
          agentId: agent.agentId,
          creatorKey: creatorOf(group).key,
          sessionId: group.sessionId,
          sessionFile: group.sessionFile,
          possibleTokens: group.possibleTokens,
          calls: group.calls,
        });
      }
      for (const group of report.creatorModelTokens ?? []) {
        const { key } = creatorOf(group);
        modelTokens.set(key, (modelTokens.get(key) ?? 0) + group.tokens);
      }
    }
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
    for (const group of report.creatorOptions) {
      creatorGroups.push({
        latest: group.latest,
        creator: creatorOf(group),
        sessions: group.sessions,
      });
    }
    for (const group of report.creators) {
      const creator = creatorOf(group);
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
  if (modelTokens && params.page.creatorModel) {
    summary.creatorModelUsage = {
      ...params.page.creatorModel,
      rows: Array.from(modelTokens, ([key, tokens]) => ({ key, tokens })),
    };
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
      page: { ...wholePage, creatorModel: undefined },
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
