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
  overviewRevision: () => string | undefined,
  publishOverview: (query: SessionUsageQuery, result: SessionsUsageResult) => boolean,
) {
  let model: CreatorModel | undefined;
  let requested: SessionUsageQuery | undefined;
  let report:
    | {
        query: SessionUsageQuery;
        partial: boolean;
        partialMessage?: string;
        usage: NonNullable<SessionsUsageResult["overview"]>["creatorModelUsage"];
        groups: SessionsUsageResult["aggregates"]["byCreator"];
      }
    | undefined;

  function matchesOverview(result: SessionsUsageResult) {
    return Boolean(result.comparisonRevision && result.comparisonRevision === overviewRevision());
  }
  function isPartial(result: SessionsUsageResult) {
    return Boolean(result.partial || (result.cacheStatus && result.cacheStatus.status !== "fresh"));
  }
  function accept(query: SessionUsageQuery, result: SessionsUsageResult, page?: SessionUsageQuery) {
    const usage = result.overview?.creatorModelUsage;
    const partial = isPartial(result);
    const mismatch = !matchesOverview(result);
    if (
      usage &&
      (!sameCreatorModel(usage, model) ||
        (mismatch && !partial && (!page || !publishOverview(page, result))))
    ) {
      report = undefined;
      requested = undefined;
      return;
    }
    const withheld = mismatch && partial;
    report = {
      query,
      usage: withheld ? undefined : usage,
      groups: withheld ? undefined : result.aggregates.byCreator,
      partialMessage: result.partial?.message ?? result.cacheStatus?.partial?.message,
      partial,
    };
  }
  const request = createPageRequest(notify, {
    task: async (
      args: { client: GatewayBrowserClient; query: SessionUsageQuery; model: CreatorModel },
      { signal },
    ) => {
      const options = { projection: "overview" as const, creatorModel: args.model, signal };
      const result = await requestSessionUsage(args.client, args.query, options);
      if (
        signal.aborted ||
        !result.overview?.creatorModelUsage ||
        isPartial(result) ||
        matchesOverview(result)
      ) {
        return { query: args.query, result };
      }
      const page = currentQuery();
      return {
        query: args.query,
        page,
        result: await requestSessionUsage(args.client, page, options),
      };
    },
    onComplete: ({ query, result, page }) => accept(query, result, page),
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
      if (
        model &&
        previous &&
        next &&
        (!next.comparisonRevision ||
          previous.comparisonRevision !== next.comparisonRevision ||
          previous.partial ||
          next.partial ||
          previous.cacheStatus?.status !== next.cacheStatus?.status)
      ) {
        cancel();
        report = undefined;
      }
      if (!requested || (report?.partial && !request.pending)) {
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
      const fresh = report?.query === requested && sameSearch;
      const current = inScope && (fresh || loading) ? report : undefined;
      return {
        model,
        rows: current?.usage?.rows,
        unavailable: Boolean(current && !current.usage),
        partial: current?.partial,
        partialMessage: current?.partialMessage,
        groups: current?.groups,
        loading,
        retained: Boolean(current && !sameSearch),
        refreshing: Boolean(current && sameSearch && !fresh),
      };
    },
  };
}
