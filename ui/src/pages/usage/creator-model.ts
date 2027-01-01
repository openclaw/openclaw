import type { SessionsUsageResult, UsageCreatorModel } from "../../../../src/shared/usage-types.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createPageRequest } from "../../lib/page-request.ts";
import { requestSessionUsage, type SessionUsageQuery } from "../../lib/sessions/usage.ts";

export type CreatorModel = UsageCreatorModel;

function sameCreatorModel(a: UsageCreatorModel | undefined, b: CreatorModel | undefined) {
  return a?.provider === b?.provider && a?.model === b?.model;
}

type ComparisonKey = {
  client: GatewayBrowserClient;
  query: SessionUsageQuery;
  model: CreatorModel;
  freshness: number;
};

type ComparisonOutcome =
  | {
      kind: "rows";
      rows: Array<{ key: string; tokens: number }>;
      groups: SessionsUsageResult["aggregates"]["byCreator"];
      providers: ReturnType<typeof providerShares>;
    }
  | { kind: "unavailable" }
  | { kind: "partial" }
  | { kind: "error" };

type ComparisonEntry = ComparisonKey & { outcome: ComparisonOutcome };

function providerShares(
  providers: Array<{ provider: string; tokens: number }> | undefined,
  rows: Array<{ tokens: number }>,
) {
  if (!providers || providers.length < 2) {
    return [];
  }
  const total = rows.reduce((sum, row) => sum + row.tokens, 0);
  if (total <= 0 || providers.reduce((sum, row) => sum + row.tokens, 0) !== total) {
    return [];
  }
  return providers
    .toSorted((a, b) => b.tokens - a.tokens)
    .map(({ provider, tokens }) => ({ provider, tokens, share: tokens / total }));
}

function outcome(result: SessionsUsageResult, model: CreatorModel): ComparisonOutcome {
  const usage = result.overview?.creatorModelUsage;
  if (!usage || !sameCreatorModel(usage, model)) {
    return { kind: "error" };
  }
  if (result.partial || (result.cacheStatus && result.cacheStatus.status !== "fresh")) {
    return { kind: "partial" };
  }
  if (usage.unavailable) {
    return { kind: "unavailable" };
  }
  return usage.rows
    ? {
        kind: "rows",
        rows: usage.rows,
        groups: result.aggregates.byCreator,
        providers: providerShares(usage.providers, usage.rows),
      }
    : { kind: "error" };
}

export function createCreatorModelScope(
  notify: () => void,
  inputs: {
    client: () => GatewayBrowserClient | null;
    currentQuery: () => SessionUsageQuery;
    isCurrent: (query: SessionUsageQuery) => boolean;
    freshness: () => number;
    gateOpen: () => boolean;
    primaryLoading: () => boolean;
  },
) {
  let selected: CreatorModel | undefined;
  let entry: ComparisonEntry | undefined;
  let inFlight: ComparisonKey | undefined;
  function settle(result?: SessionsUsageResult) {
    if (inFlight) {
      entry = {
        ...inFlight,
        outcome: result ? outcome(result, inFlight.model) : { kind: "error" },
      };
      inFlight = undefined;
    }
  }
  const request = createPageRequest(notify, {
    task: ({ client, query, model }: ComparisonKey, { signal }) =>
      requestSessionUsage(client, query, { projection: "overview", creatorModel: model, signal }),
    onComplete: settle,
    onError: () => settle(),
  });
  function matches(key: ComparisonKey) {
    return sameCreatorModel(key.model, selected) && inputs.isCurrent(key.query);
  }
  function reconcile() {
    const client = selected && inputs.client();
    const current = (key: ComparisonKey) =>
      key.client === client && key.freshness === inputs.freshness() && matches(key);
    if (inFlight && !current(inFlight)) {
      request.cancel();
      inFlight = undefined;
    }
    if (!selected || !client || inFlight || (entry && current(entry)) || !inputs.gateOpen()) {
      return;
    }
    inFlight = {
      client,
      model: selected,
      query: inputs.currentQuery(),
      freshness: inputs.freshness(),
    };
    void request.run(inFlight);
  }
  function retry() {
    entry = undefined;
    reconcile();
    notify();
  }
  function read() {
    if (!selected) {
      return null;
    }
    const current = entry && matches(entry) ? entry : undefined;
    const fresh = current?.freshness === inputs.freshness();
    const value = current?.outcome;
    if (value?.kind === "rows" && (fresh || value.rows.length > 0)) {
      return {
        model: selected,
        status: value.rows.length ? "ready" : "empty",
        rows: value.rows,
        groups: value.groups,
        providers: value.providers,
        retry,
      } as const;
    }
    if (fresh && value && value.kind !== "rows") {
      return { model: selected, status: value.kind, retry } as const;
    }
    return {
      model: selected,
      status: inFlight || inputs.primaryLoading() ? "loading" : "idle",
      retry,
    } as const;
  }
  return {
    select(next: CreatorModel | undefined) {
      if (sameCreatorModel(selected, next)) {
        return;
      }
      selected = next;
      retry();
    },
    reconcile,
    retry,
    read,
    dispose() {
      selected = undefined;
      entry = undefined;
      reconcile();
    },
  };
}
