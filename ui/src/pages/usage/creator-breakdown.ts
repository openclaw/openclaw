import type { SessionsUsageResult } from "../../../../src/shared/usage-types.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { isMissingOperatorReadScopeError } from "../../lib/gateway-errors.ts";
import { createPageRequest } from "../../lib/page-request.ts";
import { requestSessionUsage, type SessionUsageQuery } from "../../lib/sessions/usage.ts";

type Target = {
  client: GatewayBrowserClient;
  query: SessionUsageQuery;
  key: string;
  total: number;
  freshness: number;
};

type Outcome =
  | { status: "ready"; rows: Array<{ model: string; tokens: number }> }
  | { status: "unavailable" | "partial" | "error" | "loading" };

function breakdown(result: SessionsUsageResult, { key, total }: Target): Outcome {
  if (result.partial || (result.cacheStatus && result.cacheStatus.status !== "fresh")) {
    return { status: "partial" };
  }
  const creators = result.aggregates.byCreator;
  if (
    creators?.length !== 1 ||
    creators[0]?.key !== key ||
    creators[0].totals.totalTokens !== total ||
    result.totals.totalTokens !== total
  ) {
    return { status: "unavailable" };
  }
  const models = new Map<string, number>();
  let counted = 0;
  for (const { model, totals } of result.aggregates.byModel) {
    const tokens = totals.totalTokens;
    if (tokens === 0) {
      continue;
    }
    if (!model || model === "unknown" || !Number.isFinite(tokens) || tokens < 0) {
      return { status: "unavailable" };
    }
    counted += tokens;
    models.set(model, (models.get(model) ?? 0) + tokens);
  }
  return counted === total
    ? {
        status: "ready",
        rows: Array.from(models, ([model, tokens]) => ({ model, tokens })).toSorted(
          (a, b) => b.tokens - a.tokens,
        ),
      }
    : { status: "unavailable" };
}

export function createCreatorBreakdown(
  notify: () => void,
  inputs: {
    client: () => GatewayBrowserClient | null;
    canRead: () => boolean;
    currentQuery: () => SessionUsageQuery;
    isCurrent: (target: Target) => boolean;
    freshness: () => number;
    onAccessLoss: (error: unknown) => void;
  },
) {
  let target: Target | undefined;
  let value: Outcome = { status: "loading" };
  const request = createPageRequest(notify, {
    task: async (requested: Target, { signal }) => {
      const result = await requestSessionUsage(
        requested.client,
        { ...requested.query, creatorKey: requested.key, offset: 0 },
        { projection: "overview", signal },
      );
      return breakdown(result, requested);
    },
    onComplete: (result) => {
      value = result;
    },
    onError: (error) => {
      if (isMissingOperatorReadScopeError(error)) {
        inputs.onAccessLoss(error);
      } else {
        value = { status: "error" };
      }
    },
  });
  function close() {
    request.cancel();
    target = undefined;
    value = { status: "loading" };
  }
  function reconcile() {
    if (
      target &&
      (target.client !== inputs.client() ||
        target.freshness !== inputs.freshness() ||
        !inputs.isCurrent(target))
    ) {
      close();
    }
  }
  function retry() {
    reconcile();
    if (!target || request.pending) {
      notify();
      return;
    }
    if (!inputs.canRead()) {
      close();
      notify();
      return;
    }
    value = { status: "loading" };
    void request.run(target);
  }
  return {
    toggle(this: void, key: string, total: number) {
      const previous = target?.key;
      close();
      const client = inputs.client();
      if (previous !== key && client && total > 0) {
        target = {
          client,
          key,
          total,
          query: inputs.currentQuery(),
          freshness: inputs.freshness(),
        };
      }
      retry();
    },
    read: () => (target ? { key: target.key, ...value, retry } : null),
    reconcile,
    dispose: close,
  };
}
