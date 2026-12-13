import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import type { SessionSystemPromptReport } from "../../../src/config/sessions/session-system-prompt-report.js";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import { promptCacheHitRate } from "../../../src/shared/prompt-cache-hit-rate.js";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import type { ApplicationGateway } from "../app/gateway.ts";
import { retryControlUiImport } from "../app/stale-chunk-reload.ts";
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
  movedFrom?: { sessionKey: string; sessionId: string; runId: string };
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
  retry: ReturnType<typeof createGatewayRetryOwner>;
  stopEarlier?: () => void;
  request?: { controller: AbortController; promise: Promise<SessionContextReportOutcome> };
};
const stores = new WeakMap<ApplicationGateway, ReturnType<typeof createSessionContextReports>>();
const keyFor = (target: SessionContextReportTarget) =>
  JSON.stringify([
    target.sessionKey.trim(),
    target.agentId,
    target.sessionId,
    target.model,
    target.provider,
    target.movedFrom?.sessionKey,
    target.movedFrom?.sessionId,
    target.movedFrom?.runId,
  ]);

function createSessionContextReports(gateway: ApplicationGateway) {
  const changes = createChangeListeners();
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
  const demanded = (key: string) =>
    [...watchers.values()].some((watcher) => watcher.key === key && watcher.presented);
  const cancel = (entry: Entry) => {
    if (entry.stopEarlier) {
      entry.stopEarlier();
      delete entry.stopEarlier;
      entry.resolved = false;
    }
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
    const target = entry.target;
    const ownsRequest = () =>
      entry.request?.controller === controller &&
      entries.get(key) === entry &&
      demanded(key) &&
      connection.isCurrent(receipt) &&
      canRead() &&
      gatewayPresentationScope(gateway).key === requestScope;
    const settle = (retryAfterMs?: number) => {
      entry.resolved = true;
      if (retryAfterMs === undefined) {
        entry.retry.reset();
        return;
      }
      entry.retry.schedule(() => {
        if (entries.get(key) === entry && demanded(key) && visible()) {
          void load(key, entry);
        }
      }, retryAfterMs);
      if (!visible()) {
        entry.retry.pause();
      }
    };
    // Usage accepts the stored key and agent separately; raw and literal rows can coexist.
    const sessionKey = target.sessionKey.trim();
    // One whole-history read serves the context breakdown and the session's total cost.
    const read = (readKey: string, throughMovedRunId?: string) =>
      requestSessionUsage(
        receipt.client,
        {
          range: "all",
          timeZone: "utc",
          scope: "instance",
          agentId: target.agentId,
        },
        {
          key: readKey,
          throughMovedRunId,
          includeContextWeight: !throughMovedRunId,
          signal: controller.signal,
        },
      );
    const promise = read(sessionKey)
      .then(async (response): Promise<SessionContextReportOutcome> => {
        const row = response.sessions.find((item) =>
          areUiSessionKeysEquivalent(item.key, sessionKey),
        );
        const sameInstance = !target.sessionId || row?.sessionId === target.sessionId;
        const own = sameInstance ? row?.usage : undefined;
        const source = target.movedFrom;
        const moved =
          sameInstance && source && entry.target === target && ownsRequest()
            ? await retryControlUiImport(
                () => import("./sessions/moved-usage.runtime.ts"),
                controller.signal,
              ).then(({ readMovedUsage }) =>
                readMovedUsage(
                  receipt.client,
                  target,
                  source,
                  own,
                  read,
                  controller.signal,
                  (matches) => {
                    entry.stopEarlier?.();
                    entry.stopEarlier = gateway.subscribeEvents((event) => {
                      if (matches(event)) {
                        invalidate(key, entry);
                      }
                    });
                  },
                ),
              )
            : undefined;
        if (!ownsRequest()) {
          return "retired";
        }
        if (!moved?.watching) {
          entry.stopEarlier?.();
          delete entry.stopEarlier;
        }
        if (entry.target !== target) {
          if (moved?.retryAfterMs !== undefined) {
            entry.snapshot = { ...entry.snapshot, loading: false };
            settle(moved.retryAfterMs);
          }
          return "retired";
        }
        const usage = moved?.usage ?? own;
        const countersIncomplete = Boolean(response.partial || row?.computing || moved?.partial);
        const report = row?.contextWeight;
        const matches =
          report &&
          sameInstance &&
          (!target.sessionId || !report.sessionId || report.sessionId === target.sessionId) &&
          (!report.model || !target.model || report.model === target.model) &&
          (!report.provider || !target.provider || report.provider === target.provider);
        entry.snapshot = {
          report: matches ? report : null,
          cost: usage
            ? {
                usd: usage.totalCost,
                partial: countersIncomplete || Boolean(usage.missingCostEntries),
                unpriced: usage.totalCost === 0 && usage.missingCostEntries > 0,
                // Unlike cost, a ratio of incomplete counters is no bound: withhold it.
                cacheHitRate: countersIncomplete ? null : promptCacheHitRate(usage),
                input: usage.input,
                output: usage.output,
              }
            : null,
          loading: false,
          failed: false,
          offline: false,
        };
        settle(moved?.retryAfterMs);
        return "ready";
      })
      .catch((error: unknown): SessionContextReportOutcome => {
        if (!ownsRequest()) {
          return "retired";
        }
        const transient = isRetryableGatewayReadError(error, "sessions.usage");
        entry.snapshot = {
          report: transient ? entry.snapshot.report : null,
          cost: transient ? entry.snapshot.cost : null,
          loading: false,
          failed: true,
          offline: false,
        };
        const hint = error instanceof GatewayProtocolRequestError ? error.retryAfterMs : undefined;
        settle(transient ? (hint ?? 0) : undefined);
        return "failed";
      })
      .finally(() => {
        if (entry.request?.controller !== controller) {
          return;
        }
        delete entry.request;
        if (!entry.resolved && entry.target !== target && demanded(key)) {
          void load(key, entry);
        } else {
          changes.publish();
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
    readable = nextReadable;
    scope = nextScope;
    for (const entry of entries.values()) {
      cancel(entry);
      entry.retry.reset();
      entry.resolved = false;
      entry.snapshot = empty();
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

  function invalidate(key: string, entry: Entry) {
    entry.target = { ...entry.target };
    entry.resolved = false;
    loadIfNeeded(key, entry);
  }

  function loadIfNeeded(key: string, entry: Entry) {
    if (!visible()) {
      cancel(entry);
      entry.retry.pause();
    } else if (demanded(key) && !entry.retry.resume() && !entry.resolved) {
      void load(key, entry);
    }
  }

  function visibilityChanged() {
    for (const [key, entry] of entries) {
      loadIfNeeded(key, entry);
    }
    changes.publish();
  }

  return {
    subscribe: changes.subscribe,
    get(target: SessionContextReportTarget): SessionContextReportSnapshot {
      return entries.get(keyFor(target))?.snapshot ?? empty();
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
          snapshot: empty(),
          resolved: false,
          retry: createGatewayRetryOwner(),
        };
        entries.set(key, entry);
      }
      if (presented && entry.target.used !== target.used) {
        entry.target = { ...target };
        entry.resolved = false;
      }
      releaseUnused();
      if (presented) {
        loadIfNeeded(key, entry);
      }
      changes.publish();
    },
    invalidateMovedUsage(
      source: NonNullable<SessionContextReportTarget["movedFrom"]>,
      agentId: string,
    ) {
      for (const [key, entry] of entries) {
        const { movedFrom, agentId: agent } = entry.target;
        if (
          movedFrom?.runId === source.runId &&
          movedFrom.sessionId === source.sessionId &&
          movedFrom.sessionKey === source.sessionKey &&
          (!agent || agent === agentId)
        ) {
          invalidate(key, entry);
        }
      }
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
