import { notifyPreparedModelRuntimePublication } from "./prepared-model-runtime.publication-events.js";

type FastModeCatalog = {
  isCurrent: () => boolean;
  refresh: (pluginId: string) => boolean;
};

const catalogs = new Set<WeakRef<FastModeCatalog>>();

export function trackFastModeCatalog(catalog: FastModeCatalog): void {
  for (const tracked of catalogs) {
    if (!tracked.deref()) {
      catalogs.delete(tracked);
    }
  }
  catalogs.add(new WeakRef(catalog));
}

export function publishChangedFastModeSupport(pluginId: string): void {
  let changed = false;
  for (const tracked of catalogs) {
    const catalog = tracked.deref();
    if (!catalog?.isCurrent()) {
      catalogs.delete(tracked);
      continue;
    }
    changed = catalog.refresh(pluginId) || changed;
  }
  if (changed) {
    notifyPreparedModelRuntimePublication({
      phase: "catalog-observation",
      modelFactsChanged: false,
    });
  }
}
