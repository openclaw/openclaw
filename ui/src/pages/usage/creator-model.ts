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
  aggregates: SessionsUsageResult["aggregates"],
  rows: Array<{ tokens: number }>,
  { model, query }: ComparisonKey,
) {
  if (!model.model || model.provider !== undefined) {
    return [];
  }
  const providers = new Map<string, number>();
  const add = (provider: string | undefined, tokens: number) => {
    if (provider && provider !== "unknown" && tokens > 0) {
      providers.set(provider, (providers.get(provider) ?? 0) + tokens);
    }
  };
  if (query.selectedDays?.length) {
    const days = new Set(query.selectedDays);
    for (const entry of aggregates.modelDaily ?? []) {
      if (entry.model === model.model && days.has(entry.date)) {
        add(entry.provider, entry.tokens);
      }
    }
  } else {
    for (const entry of aggregates.byModel) {
      if (entry.model === model.model) {
        add(entry.provider, entry.totals.totalTokens);
      }
    }
  }
  const total = rows.reduce((sum, row) => sum + row.tokens, 0);
  if (providers.size < 2 || [...providers.values()].reduce((sum, n) => sum + n, 0) !== total) {
    return [];
  }
  return [...providers]
    .toSorted((a, b) => b[1] - a[1])
    .map(([provider, tokens]) => ({ provider, tokens, share: tokens / total }));
}

function outcome(result: SessionsUsageResult, key: ComparisonKey): ComparisonOutcome {
  const usage = result.overview?.creatorModelUsage;
  if (!usage || !sameCreatorModel(usage, key.model)) {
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
        providers: providerShares(result.aggregates, usage.rows, key),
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
        outcome: result ? outcome(result, inFlight) : { kind: "error" },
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
