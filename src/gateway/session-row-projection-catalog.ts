import { isDeepStrictEqual } from "node:util";
import { registerPreparedModelRuntimePublicationListener } from "../agents/prepared-model-runtime.publication-events.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import {
  readPreparedGatewaySessionRowPolicy,
  withoutRetiredPluginPolicy,
} from "./server-model-catalog-view.js";
import type { Inputs } from "./session-row-projection-record.js";

function changedModelAgents(previous: Inputs["modelCatalog"], next: Inputs["modelCatalog"]) {
  // Missing policy owners can still resolve rows through active plugin metadata.
  if (
    !(previous instanceof Map) ||
    !(next instanceof Map) ||
    previous.size === 0 ||
    previous.size !== next.size
  ) {
    return undefined;
  }
  const changed = new Set<string>();
  for (const [agentId, catalog] of previous) {
    const replacement = next.get(agentId);
    if (
      catalog === undefined ||
      replacement === undefined ||
      readPreparedGatewaySessionRowPolicy(catalog) === undefined ||
      readPreparedGatewaySessionRowPolicy(replacement) === undefined
    ) {
      return undefined;
    }
    if (
      !isDeepStrictEqual(
        readPreparedGatewaySessionRowPolicy(catalog),
        readPreparedGatewaySessionRowPolicy(replacement),
      )
    ) {
      changed.add(agentId);
    }
  }
  return changed;
}

/** The projection's one catalog snapshot survives asynchronous renewal. */
export function createSessionRowProjectionCatalog(params: {
  modelCatalog?: Inputs["modelCatalog"];
  getModelCatalog?: () => Promise<Inputs["modelCatalog"]>;
  onInvalidated: () => void;
  onRefreshed: (changedAgents: ReadonlySet<string> | undefined) => void;
}) {
  let modelCatalog = params.modelCatalog;
  let catalogDirty = Boolean(params.getModelCatalog);
  let pending: Promise<void> | undefined;
  let replacement: Promise<void> | undefined;
  let runtimeInvalidated = false;
  let presented:
    | { source: object; value: Inputs["modelCatalog"] & Map<unknown, unknown> }
    | undefined;
  const lifecycle = new AbortController();
  const unsubscribe = registerPreparedModelRuntimePublicationListener((event) => {
    if (event.phase === "catalog-status") {
      return;
    }
    if (event.phase === "invalidated" && (event.replacement || event.modelFactsChanged !== false)) {
      runtimeInvalidated = true;
    }
    if (event.phase === "invalidated" && event.replacement) {
      replacement = event.replacement;
      const settled = () => {
        // A superseded reload must not release its successor's catalog gate.
        if (!lifecycle.signal.aborted && replacement === event.replacement) {
          replacement = undefined;
          params.onInvalidated();
        }
      };
      // Scoped auth invalidations need not publish globally; only the owner gate can pause reads.
      void replacement.then(settled, settled).catch(() => {});
    }
    // An incomplete catalog read still needs the next publication to recover its rows.
    if (
      event.phase !== "failed" &&
      event.modelFactsChanged === false &&
      modelCatalog !== undefined &&
      (!(modelCatalog instanceof Map) || ![...modelCatalog.values()].includes(undefined))
    ) {
      return;
    }
    params.onInvalidated();
  });
  const catalog = {
    /** Reads serve the retained catalog at once, minus retired plugins; publication re-projects. */
    get current() {
      if (!(modelCatalog instanceof Map)) {
        return modelCatalog;
      }
      const views = new Map(
        [...modelCatalog].map(([agentId, view]) => [
          agentId,
          view && withoutRetiredPluginPolicy(view),
        ]),
      );
      const matches = (other: Map<unknown, unknown>) =>
        [...views].every(([agentId, view]) => other.get(agentId) === view);
      if (matches(modelCatalog)) {
        return modelCatalog;
      }
      // Keep one identity per retired set so row and search caches stay warm.
      if (presented?.source !== modelCatalog || !matches(presented.value)) {
        presented = { source: modelCatalog, value: views };
      }
      return presented.value;
    },
    get isRefreshing() {
      return !lifecycle.signal.aborted && pending !== undefined;
    },
    get needsInitialRead() {
      return catalogDirty && modelCatalog === undefined;
    },
    get needsCurrentRead() {
      return Boolean(params.getModelCatalog) && runtimeInvalidated;
    },
    async prepareCurrent(abortSignal?: AbortSignal): Promise<void> {
      const signal = abortSignal
        ? AbortSignal.any([abortSignal, lifecycle.signal])
        : lifecycle.signal;
      signal.throwIfAborted();
      do {
        signal.throwIfAborted();
        if (replacement) {
          await racePromiseWithAbortSignal(replacement, signal);
          continue;
        }
        await racePromiseWithAbortSignal(() => catalog.refresh(), signal);
      } while (catalog.needsCurrentRead);
      signal.throwIfAborted();
    },
    invalidate() {
      if (params.getModelCatalog) {
        catalogDirty = true;
      }
    },
    refresh() {
      if (
        lifecycle.signal.aborted ||
        !catalogDirty ||
        (replacement && modelCatalog !== undefined)
      ) {
        return Promise.resolve();
      }
      if (pending) {
        return pending;
      }
      const work = (async () => {
        const next = await params.getModelCatalog?.();
        // Replacement can begin while the catalog read yields.
        if (lifecycle.signal.aborted || (replacement && modelCatalog !== undefined)) {
          return;
        }
        // A concurrent catalog change is adopted by the next publication. Rows presented
        // without a retired plugin's policy re-project against its replacement.
        const changed =
          presented?.source === modelCatalog ? undefined : changedModelAgents(modelCatalog, next);
        modelCatalog = next;
        catalogDirty = false;
        runtimeInvalidated = false;
        params.onRefreshed(changed);
      })().finally(() => {
        pending = undefined;
      });
      pending = work;
      void work.catch(() => {});
      return work;
    },
    dispose() {
      lifecycle.abort(new Error("Session row projection is no longer active"));
      unsubscribe();
    },
  };
  return catalog;
}
