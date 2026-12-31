import type { SessionsUsageResult, UsageCreatorModel } from "../../../../src/shared/usage-types.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createPageRequest } from "../../lib/page-request.ts";
import { requestSessionUsage, type SessionUsageQuery } from "../../lib/sessions/usage.ts";

export type CreatorModel = UsageCreatorModel;

function sameCreatorModel(a: UsageCreatorModel | undefined, b: CreatorModel | undefined) {
  return a?.provider === b?.provider && a?.model === b?.model;
}

export function createCreatorModelScope(
  notify: () => void,
  client: () => GatewayBrowserClient | null,
  currentQuery: () => SessionUsageQuery,
  matchesFilters: (query: SessionUsageQuery) => boolean,
  overviewLoading: () => boolean,
) {
  let model: CreatorModel | undefined;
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
  function load() {
    const connection = client();
    if (!model || !connection || overviewLoading()) {
      return false;
    }
    void request.run({ client: connection, query: currentQuery(), model });
    return true;
  }
  return {
    cancel: request.cancel,
    select(next: CreatorModel | undefined) {
      if (sameCreatorModel(model, next)) {
        return;
      }
      request.cancel();
      model = next;
      report = undefined;
      if (!next || !load()) {
        notify();
      }
    },
    refresh: load,
    resume() {
      if (
        !request.pending &&
        (!report || !matchesFilters(report.query) || report.query.query !== currentQuery().query)
      ) {
        load();
      }
    },
    read() {
      if (!model) {
        return null;
      }
      const loading = overviewLoading() || request.pending;
      const inScope = report && matchesFilters(report.query);
      const sameSearch = report?.query.query === currentQuery().query;
      const current = inScope && (sameSearch || loading) ? report : undefined;
      return {
        model,
        rows: current?.usage?.rows,
        unavailable: Boolean(current && !current.usage),
        partial: current?.partial,
        groups: current?.groups,
        loading,
        retained: Boolean(current && !sameSearch),
      };
    },
  };
}
