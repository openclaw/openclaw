import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import type { SessionSystemPromptReport } from "../../../src/config/sessions/session-system-prompt-report.js";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import { promptCacheHitRate } from "../../../src/shared/prompt-cache-hit-rate.js";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import type { ApplicationGateway } from "../app/gateway.ts";
import { createGatewayConnectionLifecycle } from "./gateway-connection-lifecycle.ts";
import { isRetryableGatewayReadError } from "./gateway-errors.ts";
import { canCallGatewayMethod } from "./gateway-methods.ts";
import { createGatewayRetryOwner } from "./gateway-retry.ts";
import { formatMissingOperatorReadScopeMessage } from "./permission-error.ts";
import { listen } from "./reactive/listener.ts";
import { areUiSessionKeysEquivalent } from "./sessions/session-key.ts";
import { requestSessionUsage } from "./sessions/usage.ts";

type SessionContextReportTarget = {
  sessionKey: string;
  agentId?: string;
  sessionId?: string;
  model?: string;
  provider?: string;
  used: number;
};
/** Lifetime spend for the bound session instance; the session row only carries the latest run. */
export type SessionCostTotal = {
  usd: number;
  /** Some usage is still being summarized or lacks a price: the total is a lower bound. */
  partial: boolean;
  /** Usage exists but none of it has a price; never present that as $0. */
  unpriced: boolean;
  /** Share of prompt tokens served from the provider cache; null when no prompt was billed. */
  cacheHitRate: number | null;
  /** Lifetime uncached input and output tokens; lower bounds while `partial`. */
  input: number;
  output: number;
};
type SessionContextReportSnapshot = {
  report: SessionSystemPromptReport | null;
  cost: SessionCostTotal | null;
  loading: boolean;
  failed: boolean;
  offline: boolean;
  blockedReason?: string;
};
type SessionContextReportOutcome = "ready" | "failed" | "offline" | "retired";

type Entry = {
  target: SessionContextReportTarget;
  snapshot: SessionContextReportSnapshot;
  resolved: boolean;
  accepted?: number;
  retry: ReturnType<typeof createGatewayRetryOwner>;
  request?: { controller: AbortController; promise: Promise<SessionContextReportOutcome> };
};
const RETAINED_LIMIT = 32;
const stores = new WeakMap<ApplicationGateway, ReturnType<typeof createSessionContextReports>>();
const keyFor = (target: SessionContextReportTarget) =>
  JSON.stringify([
    target.sessionKey.trim(),
    target.agentId,
    target.sessionId,
    target.model,
    target.provider,
  ]);

function createSessionContextReports(gateway: ApplicationGateway) {
  const changes = createChangeListeners();
  // Entries outlive their watchers so a remount or reconnect in one scope paints known values.
  const entries = new Map<string, Entry>();
  const watchers = new Map<object, { key: string; presented: boolean }>();
  const connection = createGatewayConnectionLifecycle(gateway.snapshot);
  let scope = gatewayPresentationScope(gateway).key;
  // Usage reads are registered but intentionally omitted from the advertised method catalog.
  const canRead = () =>
    canCallGatewayMethod(gateway.snapshot, "sessions.usage", "operator.read", {
      requireAdvertisement: false,
    });
  let readable = canRead();
  let unsubscribe: (() => void) | undefined;
  let stopVisibility: (() => void) | undefined;
  const visible = () => document.visibilityState !== "hidden";
  const empty = (): SessionContextReportSnapshot => ({
    report: null,
    cost: null,
    loading: canRead(),
    failed: false,
    offline: gateway.snapshot.phase !== "connected",
    ...(gateway.snapshot.phase === "connected" && !canRead()
      ? { blockedReason: formatMissingOperatorReadScopeMessage("the context breakdown") }
      : {}),
  });
  const retryLater = (key: string, entry: Entry, delayMs?: number) => {
    entry.retry.schedule(() => {
      if (entries.get(key) === entry && demanded(key) && visible()) {
        void load(key, entry);
      }
    }, delayMs);
    if (!visible()) {
      entry.retry.pause();
    }
  };
  const watched = (key: string, presented?: boolean) =>
    [...watchers.values()].some(
      (watcher) => watcher.key === key && (watcher.presented || !presented),
    );
  const demanded = (key: string) => watched(key, true);
  const cancel = (entry: Entry) => {
    entry.request?.controller.abort();
    delete entry.request;
    entry.snapshot = { ...entry.snapshot, loading: false };
  };

  function load(key: string, entry: Entry): Promise<SessionContextReportOutcome> {
    if (entry.request) {
      return entry.request.promise;
    }
    const receipt = connection.capture();
    if (!receipt || !canRead() || !demanded(key) || !visible()) {
      return Promise.resolve<SessionContextReportOutcome>("retired");
    }
    entry.retry.cancel();
    const controller = new AbortController();
    const requestScope = scope;
    const current = () =>
      entry.request?.controller === controller &&
      entries.get(key) === entry &&
      demanded(key) &&
      connection.isCurrent(receipt) &&
      canRead() &&
      gatewayPresentationScope(gateway).key === requestScope;
    const target = entry.target;
    // Usage accepts the stored key and agent separately; raw and literal rows can coexist.
    const sessionKey = target.sessionKey.trim();
    // One whole-history read serves the context breakdown and the session's total cost.
    const promise = requestSessionUsage(
      receipt.client,
      {
        range: "all",
        timeZone: "utc",
        scope: "instance",
        agentId: target.agentId,
      },
      { key: sessionKey, includeContextWeight: true, signal: controller.signal },
    )
      .then((response): SessionContextReportOutcome => {
        if (!current()) {
          return "retired";
        }
        const row = response.sessions.find((item) =>
          areUiSessionKeysEquivalent(item.key, sessionKey),
        );
        const inconclusive = !row && Boolean(response.partial);
        const sameInstance =
          inconclusive || !target.sessionId || row?.sessionId === target.sessionId;
        const usage = sameInstance ? row?.usage : undefined;
        const settling = Boolean(
          response.partial ||
          row?.computing ||
          (response.cacheStatus?.status ?? "fresh") !== "fresh",
        );
        const report = row?.contextWeight;
        const matches =
          report &&
          sameInstance &&
          (!target.sessionId || !report.sessionId || report.sessionId === target.sessionId) &&
          (!report.model || !target.model || report.model === target.model) &&
          (!report.provider || !target.provider || report.provider === target.provider);
        const unhydrated = inconclusive || (row && sameInstance && row.contextWeight === undefined);
        entry.snapshot = {
          report: matches ? report : unhydrated ? entry.snapshot.report : null,
          cost: usage
            ? {
                usd: usage.totalCost,
                partial: usage.missingCostEntries > 0,
                unpriced: usage.totalCost === 0 && usage.missingCostEntries > 0,
                cacheHitRate: promptCacheHitRate(usage),
                input: usage.input,
                output: usage.output,
              }
            : sameInstance && settling
              ? entry.snapshot.cost
              : null,
          loading: false,
          failed: false,
          offline: false,
        };
        // Only a settled usage row is complete for its token count; anything else is provisional.
        // Each token change replaces the target, so a count that returns mid-read still reloads.
        entry.resolved = entry.target === target;
        entry.accepted = usage && !settling ? target.used : undefined;
        if (sameInstance && (settling || unhydrated) && entry.resolved) {
          retryLater(key, entry);
        } else {
          entry.retry.reset();
        }
        return "ready";
      })
      .catch((error: unknown): SessionContextReportOutcome => {
        if (!current()) {
          return "retired";
        }
        const transient = isRetryableGatewayReadError(error, "sessions.usage");
        delete entry.accepted;
        entry.snapshot = {
          report: transient ? entry.snapshot.report : null,
          cost: transient ? entry.snapshot.cost : null,
          loading: false,
          failed: true,
          offline: false,
        };
        entry.resolved = true;
        if (transient) {
          retryLater(
            key,
            entry,
            error instanceof GatewayProtocolRequestError ? error.retryAfterMs : undefined,
          );
        } else {
          entry.retry.reset();
        }
        return "failed";
      })
      .finally(() => {
        if (entry.request?.controller !== controller) {
          return;
        }
        delete entry.request;
        changes.publish();
        if (!entry.resolved && entry.target !== target && demanded(key)) {
          void load(key, entry);
        }
      });
    entry.request = { controller, promise };
    entry.resolved = false;
    entry.snapshot = { ...entry.snapshot, loading: true, failed: false, offline: false };
    changes.publish();
    return promise;
  }

  function connectionChanged() {
    const nextScope = gatewayPresentationScope(gateway).key;
    const changed = connection.transition(gateway.snapshot);
    const nextReadable = canRead();
    if (!changed && nextScope === scope && nextReadable === readable) {
      return;
    }
    const kept = nextScope === scope;
    readable = nextReadable;
    scope = nextScope;
    for (const entry of entries.values()) {
      cancel(entry);
      entry.retry.reset();
      entry.resolved = false;
      const next = empty();
      // Known values stay across a reconnect in one scope, never once reads are refused.
      entry.snapshot =
        kept && !next.blockedReason && entry.target.sessionId
          ? { ...next, report: entry.snapshot.report, cost: entry.snapshot.cost }
          : next;
    }
    changes.publish();
    for (const [key, entry] of entries) {
      if (demanded(key)) {
        void load(key, entry);
      }
    }
  }

  function releaseUnused() {
    // Unwatched entries past the limit are dropped, oldest first.
    for (const [key, entry] of entries) {
      const retained = watched(key);
      if (!retained || !demanded(key)) {
        cancel(entry);
        entry.retry.pause();
      }
      if (!retained) {
        entry.retry.cancel();
        entry.resolved = false;
        // Without an instance id a reset under the same key is indistinguishable: never retain.
        if (entries.size > RETAINED_LIMIT || !entry.target.sessionId) {
          entries.delete(key);
        }
      }
    }
    if (watchers.size === 0) {
      unsubscribe?.();
      unsubscribe = undefined;
      stopVisibility?.();
      stopVisibility = undefined;
    }
  }

  function visibilityChanged() {
    for (const [key, entry] of entries) {
      if (!visible()) {
        cancel(entry);
        entry.retry.pause();
      } else if (demanded(key) && !entry.retry.resume() && !entry.resolved) {
        void load(key, entry);
      }
    }
    changes.publish();
  }

  return {
    subscribe: changes.subscribe,
    get(target: SessionContextReportTarget): SessionContextReportSnapshot {
      const key = keyFor(target);
      const entry = entries.get(key);
      // A scope change is published later or, with no watcher, not observed until the next watch.
      const snapshot =
        entry && gatewayPresentationScope(gateway).key === scope ? entry.snapshot : empty();
      // Totals are exact only for a settled read of this count with no reset or reload since.
      // Unlike cost, a ratio of incomplete counters is no bound: withhold it.
      return snapshot.cost && !(entry?.resolved && entry.accepted === target.used)
        ? { ...snapshot, cost: { ...snapshot.cost, partial: true, cacheHitRate: null } }
        : snapshot;
    },
    watch(owner: object, target: SessionContextReportTarget, presented = true) {
      if (!unsubscribe) {
        connectionChanged();
        unsubscribe = gateway.subscribe(connectionChanged);
        stopVisibility = listen(document, "visibilitychange", visibilityChanged);
      }
      const key = keyFor(target);
      watchers.set(owner, { key, presented });
      let entry = entries.get(key);
      if (!entry) {
        entries.set(
          key,
          (entry = {
            target: { ...target },
            snapshot: empty(),
            resolved: false,
            retry: createGatewayRetryOwner(),
          }),
        );
      }
      if (entry.target.used !== target.used) {
        entry.target = { ...target };
        entry.resolved = false;
        // A token change supersedes a pending poll for settled values, but not an error backoff.
        if (!entry.snapshot.failed) {
          entry.retry.cancel();
        }
      }
      releaseUnused();
      if (presented && visible()) {
        if (!entry.retry.resume() && !entry.resolved) {
          void load(key, entry);
        }
      }
      changes.publish();
    },
    unwatch(owner: object) {
      if (!watchers.delete(owner)) {
        return;
      }
      releaseUnused();
      changes.publish();
    },
    refresh(target: SessionContextReportTarget) {
      const key = keyFor(target);
      const entry = entries.get(key);
      if (entry && demanded(key) && visible() && !connection.capture()) {
        return Promise.resolve<SessionContextReportOutcome>("offline");
      }
      return entry ? load(key, entry) : Promise.resolve<SessionContextReportOutcome>("retired");
    },
  };
}

/** A retained pane and its composer popover share one scoped read and accepted result. */
export function sessionContextReportsForGateway(gateway: ApplicationGateway) {
  let store = stores.get(gateway);
  if (!store) {
    store = createSessionContextReports(gateway);
    stores.set(gateway, store);
  }
  return store;
}
