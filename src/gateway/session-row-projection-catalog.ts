import { isDeepStrictEqual } from "node:util";
import { registerPreparedModelRuntimePublicationListener } from "../agents/prepared-model-runtime.publication-events.js";
import { readPreparedGatewaySessionRowPolicy } from "./server-model-catalog-view.js";
import type { Inputs } from "./session-row-projection-record.js";

function changedModelAgents(previous: Inputs["modelCatalog"], next: Inputs["modelCatalog"]) {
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

export function createSessionRowProjectionCatalog(params: {
  modelCatalog?: Inputs["modelCatalog"];
  getModelCatalog?: () => Promise<Inputs["modelCatalog"]>;
  onInvalidated: () => void;
  onRefreshed: (changedAgents: ReadonlySet<string> | undefined) => void;
}) {
  let modelCatalog = params.modelCatalog;
  let catalogDirty = Boolean(params.getModelCatalog);
  let invalidationRevision = 0;
  let pending: Promise<void> | undefined;
  let replacement: Promise<void> | undefined;
  let presentedDuringReplacement = false;
  const lifecycle = new AbortController();
  const unsubscribe = registerPreparedModelRuntimePublicationListener((event) => {
    if (event.phase === "catalog-status") {
      return;
    }
    if (event.phase === "invalidated" && event.replacement) {
      replacement = event.replacement;
      const settled = () => {
        if (!lifecycle.signal.aborted && replacement === event.replacement) {
          replacement = undefined;
          params.onInvalidated();
        }
      };
      void replacement.then(settled, settled).catch(() => {});
    }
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
    get current() {
      return modelCatalog;
    },
    notePresented() {
      if (replacement) {
        presentedDuringReplacement = true;
      }
    },
    get isRefreshing() {
      return !lifecycle.signal.aborted && pending !== undefined;
    },
    get hasPendingWork() {
      return (
        !lifecycle.signal.aborted &&
        (catalogDirty || pending !== undefined || replacement !== undefined)
      );
    },
    get needsInitialRead() {
      return catalogDirty && modelCatalog === undefined;
    },
    invalidate() {
      if (params.getModelCatalog) {
        catalogDirty = true;
        invalidationRevision++;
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
      const readRevision = invalidationRevision;
      const work = (async () => {
        const next = await params.getModelCatalog?.();
        if (lifecycle.signal.aborted || (replacement && modelCatalog !== undefined)) {
          return;
        }
        const changed = presentedDuringReplacement
          ? undefined
          : changedModelAgents(modelCatalog, next);
        modelCatalog = next;
        catalogDirty = invalidationRevision !== readRevision;
        presentedDuringReplacement = false;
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
