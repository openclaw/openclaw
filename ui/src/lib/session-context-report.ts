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
  incomplete: boolean;
  accepted?: number;
  retry: ReturnType<typeof createGatewayRetryOwner>;
  request?: { controller: AbortController; promise: Promise<SessionContextReportOutcome> };
};
const KNOWN_LIMIT = 32;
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
  const entries = new Map<string, Entry>();
  // Last accepted values per exact target, kept across remounts and reconnects in one scope.
  const known = new Map<
    string,
    Pick<SessionContextReportSnapshot, "report" | "cost"> & { used: number }
  >();
  const restorable = (key: string) =>
    gatewayPresentationScope(gateway).key === scope &&
    (canRead() || gateway.snapshot.phase !== "connected")
      ? known.get(key)
      : undefined;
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
  const empty = (key?: string): SessionContextReportSnapshot => ({
    report: null,
    cost: null,
    ...(key && restorable(key)
      ? { report: restorable(key)!.report, cost: restorable(key)!.cost }
      : undefined),
    loading: canRead(),
    failed: false,
    offline: gateway.snapshot.phase !== "connected",
    ...(gateway.snapshot.phase === "connected" && !canRead()
      ? { blockedReason: formatMissingOperatorReadScopeMessage("the context breakdown") }
      : {}),
  });
  const demanded = (key: string) =>
    [...watchers.values()].some((watcher) => watcher.key === key && watcher.presented);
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
          (response.cacheStatus?.status ?? "fresh") !== "fresh" ||
          entry.target.used !== target.used,
        );
        const pendingCost =
          !usage && sameInstance && (row?.computing || inconclusive) && entry.snapshot.cost
            ? { ...entry.snapshot.cost, partial: true, cacheHitRate: null }
            : null;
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
                partial: settling || usage.missingCostEntries > 0,
                unpriced: usage.totalCost === 0 && usage.missingCostEntries > 0,
                // Unlike cost, a ratio of incomplete counters is no bound: withhold it.
                cacheHitRate: settling ? null : promptCacheHitRate(usage),
                input: usage.input,
                output: usage.output,
              }
            : pendingCost,
          loading: false,
          failed: false,
          offline: false,
        };
        known.delete(key);
        entry.accepted = target.used;
        known.set(key, {
          report: entry.snapshot.report,
          cost: entry.snapshot.cost,
          used: target.used,
        });
        if (known.size > KNOWN_LIMIT) {
          known.delete(known.keys().next().value!);
        }
        entry.resolved = entry.target.used === target.used;
        entry.incomplete = Boolean(sameInstance && (settling || unhydrated) && entry.resolved);
        if (entry.incomplete) {
          entry.retry.schedule(() => {
            if (entries.get(key) === entry && demanded(key) && visible()) {
              void load(key, entry);
            }
          });
          if (!visible()) {
            entry.retry.pause();
          }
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
        if (!transient) {
          known.delete(key);
        }
        entry.snapshot = {
          report: transient ? entry.snapshot.report : null,
          cost: transient ? entry.snapshot.cost : null,
          loading: false,
          failed: true,
          offline: false,
        };
        entry.resolved = true;
        entry.incomplete = false;
        if (transient) {
          entry.retry.schedule(
            () => {
              if (entries.get(key) === entry && demanded(key) && visible()) {
                void load(key, entry);
              }
            },
            error instanceof GatewayProtocolRequestError ? error.retryAfterMs : undefined,
          );
          if (!visible()) {
            entry.retry.pause();
          }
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
        if (!entry.resolved && entry.target.used !== target.used && demanded(key)) {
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
    if (nextScope !== scope || (gateway.snapshot.phase === "connected" && !nextReadable)) {
      known.clear();
    }
    readable = nextReadable;
    scope = nextScope;
    for (const [key, entry] of entries) {
      cancel(entry);
      entry.retry.reset();
      entry.resolved = false;
      entry.snapshot = empty(key);
      entry.accepted = restorable(key)?.used;
    }
    changes.publish();
    for (const [key, entry] of entries) {
      if (demanded(key)) {
        void load(key, entry);
      }
    }
  }

  function releaseUnused() {
    for (const [key, entry] of entries) {
      const retained = [...watchers.values()].some((watcher) => watcher.key === key);
      if (!retained || !demanded(key)) {
        cancel(entry);
        entry.retry.pause();
      }
      if (!retained) {
        entry.retry.cancel();
        entries.delete(key);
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
      const snapshot = entry?.snapshot ?? empty(key);
      const accepted = entry ? entry.accepted : restorable(key)?.used;
      return snapshot.cost && accepted !== undefined && accepted !== target.used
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
        entry = {
          target: { ...target },
          snapshot: empty(key),
          resolved: false,
          incomplete: false,
          accepted: restorable(key)?.used,
          retry: createGatewayRetryOwner(),
        };
        entries.set(key, entry);
      }
      const usageChanged = presented && entry.target.used !== target.used;
      if (usageChanged) {
        entry.target = { ...target };
        entry.resolved = false;
        if (entry.incomplete) {
          entry.incomplete = false;
          entry.retry.cancel();
        }
      }
      releaseUnused();
      if (presented && visible()) {
        if (!entry.retry.resume() && (usageChanged || !entry.resolved)) {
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
