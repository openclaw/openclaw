import { usageModelIdentity } from "../../../../src/shared/usage-aggregates.js";
import type { SessionsUsageResult, UsageCreatorModel } from "../../../../src/shared/usage-types.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createPageRequest } from "../../lib/page-request.ts";
import { requestSessionUsage, type SessionUsageQuery } from "../../lib/sessions/usage.ts";

export type CreatorModel = UsageCreatorModel;

function sameCreatorModel(a: UsageCreatorModel | undefined, b: CreatorModel | undefined) {
  return a?.provider === b?.provider && a?.model === b?.model;
}

function sameTotals(a: SessionsUsageResult["totals"], b: SessionsUsageResult["totals"]) {
  return a.totalTokens === b.totalTokens && a.totalCost === b.totalCost;
}

function sameCreatorPopulation(previous: SessionsUsageResult, next: SessionsUsageResult) {
  const before = previous.aggregates.byCreator ?? [];
  const after = next.aggregates.byCreator ?? [];
  if (
    before.length !== after.length ||
    previous.overview?.total !== next.overview?.total ||
    previous.aggregates.byModel.length !== next.aggregates.byModel.length ||
    !sameTotals(previous.totals, next.totals)
  ) {
    return false;
  }
  const groups = new Map(before.map((group) => [group.key, group]));
  const models = new Map(
    previous.aggregates.byModel.map((row) => [usageModelIdentity(row.provider, row.model), row]),
  );
  return (
    after.every(({ key, sessionCount, totals }) => {
      const group = groups.get(key);
      return group?.sessionCount === sessionCount && sameTotals(group.totals, totals);
    }) &&
    next.aggregates.byModel.every(({ provider, model, count, totals }) => {
      const row = models.get(usageModelIdentity(provider, model));
      return row?.count === count && sameTotals(row.totals, totals);
    })
  );
}

export function createCreatorModelScope(
  notify: () => void,
  client: () => GatewayBrowserClient | null,
  currentQuery: () => SessionUsageQuery,
  matchesFilters: (query: SessionUsageQuery) => boolean,
  overviewLoading: () => boolean,
) {
  let model: CreatorModel | undefined;
  let requested: SessionUsageQuery | undefined;
  let report:
    | {
        query: SessionUsageQuery;
        partial: boolean;
        usage: NonNullable<SessionsUsageResult["overview"]>["creatorModelUsage"];
        groups: SessionsUsageResult["aggregates"]["byCreator"];
      }
    | undefined;

  function accept(query: SessionUsageQuery, result: SessionsUsageResult) {
    const usage = result.overview?.creatorModelUsage;
    report =
      !usage || sameCreatorModel(usage, model)
        ? {
            query,
            usage,
            groups: result.aggregates.byCreator,
            partial: Boolean(
              result.partial || (result.cacheStatus && result.cacheStatus.status !== "fresh"),
            ),
          }
        : undefined;
  }
  const request = createPageRequest(notify, {
    task: async (
      args: { client: GatewayBrowserClient; query: SessionUsageQuery; model: CreatorModel },
      { signal },
    ) => ({
      query: args.query,
      result: await requestSessionUsage(args.client, args.query, {
        projection: "overview",
        creatorModel: args.model,
        signal,
      }),
    }),
    onComplete: ({ query, result }) => accept(query, result),
    onError: () => {
      report = undefined;
    },
  });
  function cancel() {
    requested = undefined;
    request.cancel();
  }
  function load() {
    const connection = client();
    if (!model || !connection || overviewLoading()) {
      return false;
    }
    const { offset: _offset, sort: _sort, sortDirection: _direction, ...query } = currentQuery();
    requested = query;
    void request.run({ client: connection, query, model });
    return true;
  }
  return {
    cancel,
    get selected() {
      return model !== undefined;
    },
    select(next: CreatorModel | undefined) {
      if (sameCreatorModel(model, next)) {
        return;
      }
      cancel();
      model = next;
      report = undefined;
      if (!next || !load()) {
        notify();
      }
    },
    beginOverview(refresh: boolean) {
      if (
        requested &&
        (refresh || !matchesFilters(requested) || requested.query !== currentQuery().query)
      ) {
        cancel();
      }
    },
    resume(previous?: SessionsUsageResult | null, next?: SessionsUsageResult) {
      if (model && previous && next && !sameCreatorPopulation(previous, next)) {
        cancel();
        report = undefined;
      }
      if (!requested) {
        load();
      }
    },
    read() {
      if (!model) {
        return null;
      }
      const loading = overviewLoading() || request.pending;
      const inScope = report && matchesFilters(report.query);
      const fresh = report?.query === requested && requested?.query === currentQuery().query;
      const current = inScope && (fresh || loading) ? report : undefined;
      return {
        model,
        rows: current?.usage?.rows,
        unavailable: Boolean(current && !current.usage),
        partial: current?.partial,
        groups: current?.groups,
        loading,
        retained: Boolean(current && !fresh),
      };
    },
  };
}
