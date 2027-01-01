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
    currentTotal: (target: Target) => number | "incomplete" | undefined;
    freshness: () => number;
    onAccessLoss: (error: unknown) => void;
  },
) {
  let target: Target | undefined;
  let value: Outcome | { status: "suspended" } = { status: "loading" };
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
  function load(current: Target) {
    if (!inputs.canRead()) {
      close();
      notify();
      return;
    }
    if (target?.total !== current.total || value.status !== "ready") {
      value = { status: "loading" };
    }
    target = current;
    void request.run(current);
  }
  function reconcile() {
    if (!target) {
      return;
    }
    const total = inputs.currentTotal(target);
    if (target.client !== inputs.client() || total === undefined) {
      close();
      return;
    }
    if (total === "incomplete") {
      request.cancel();
      value = { status: "suspended" };
      return;
    }
    if (!(total > 0)) {
      close();
      return;
    }
    const freshness = inputs.freshness();
    if (value.status === "suspended" || target.freshness !== freshness || target.total !== total) {
      load({ ...target, query: inputs.currentQuery(), total, freshness });
    }
  }
  function retry() {
    reconcile();
    if (target && value.status !== "suspended" && !request.pending) {
      load(target);
    } else {
      notify();
    }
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
    read: () =>
      target
        ? {
            key: target.key,
            status: request.pending ? ("loading" as const) : value.status,
            rows: value.status === "ready" ? value.rows : undefined,
            retry,
          }
        : null,
    reconcile,
    dispose: close,
  };
}
