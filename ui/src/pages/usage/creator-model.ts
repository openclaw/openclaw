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
  isCurrent: (query: SessionUsageQuery) => boolean,
  overviewLoading: () => boolean,
) {
  let model: CreatorModel | undefined;
  let report:
    | {
        query: SessionUsageQuery;
        partial: boolean;
        usage: NonNullable<NonNullable<SessionsUsageResult["overview"]>["creatorModelUsage"]>;
        groups: SessionsUsageResult["aggregates"]["byCreator"];
      }
    | undefined;

  function accept(query: SessionUsageQuery, result: SessionsUsageResult) {
    const usage = result.overview?.creatorModelUsage;
    report =
      usage && sameCreatorModel(usage, model)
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
    get model() {
      return model;
    },
    cancel: request.cancel,
    resume() {
      if (!request.pending && (!report || !isCurrent(report.query))) {
        load();
      }
    },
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
    acceptOverview(
      query: SessionUsageQuery,
      requested: CreatorModel | undefined,
      result: SessionsUsageResult,
    ) {
      accept(query, result);
      if (model && !sameCreatorModel(requested, model)) {
        load();
      }
    },
    read() {
      if (!model) {
        return null;
      }
      const current = report && isCurrent(report.query) ? report : undefined;
      return {
        model,
        rows: current?.partial ? undefined : current?.usage.rows,
        unavailable: current?.usage.unavailable,
        partial: current?.partial,
        groups: current?.groups,
        loading: overviewLoading() || request.pending,
      };
    },
  };
}
