import type { Model } from "../llm/types.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import { copyPreparedModelRuntimeAuthBindings } from "./prepared-model-runtime-auth.js";
import { mergePreparedNativeCatalog } from "./prepared-model-runtime.catalog-publication.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";

const catalogCaptures = new WeakMap<
  PreparedModelRuntimeSnapshot,
  {
    models: ReadonlyMap<string, readonly Model[]> | undefined;
    catalog: ModelCatalogSnapshot | undefined;
    admittedCatalog: ModelCatalogSnapshot;
    capturedSnapshot: PreparedModelRuntimeSnapshot;
    memo: Map<string, Promise<Model>>;
  }
>();

/** Passive inventory captured at admission; the caller must hold the matching turn lease. */
export function readCapturedPreparedModelRuntimeCatalog(
  snapshot: PreparedModelRuntimeSnapshot,
): ModelCatalogSnapshot | undefined {
  return snapshot.capturedModelCatalog?.admitted;
}

/** Exact catalog the picker read at admission; route evidence for native-owned models. */
export function readAdmittedPublishedModelCatalog(
  snapshot: PreparedModelRuntimeSnapshot,
): ModelCatalogSnapshot | undefined {
  return snapshot.capturedModelCatalog?.published;
}

/** Captures published executable and native model facts without changing any open lease. */
export function capturePreparedModelRuntimeCatalog(
  snapshot: PreparedModelRuntimeSnapshot,
  source: PreparedModelRuntimeSnapshot | undefined,
): PreparedModelRuntimeSnapshot {
  const models = source?.readPublishedModels?.();
  const catalog = source?.readFullModelCatalog?.();
  let cached = catalogCaptures.get(snapshot);
  if (!cached || cached.models !== models || cached.catalog !== catalog) {
    const nativeCatalog =
      catalog &&
      (catalog.entries.some((entry) => entry.nativeRuntime) ||
        catalog.routeVariants.some((entry) => entry.nativeRuntime));
    const hasCatalogFacts =
      catalog &&
      (catalog.entries.length > 0 ||
        catalog.routeVariants.length > 0 ||
        snapshot.modelCatalog.entries.length > 0 ||
        snapshot.modelCatalog.routeVariants.length > 0);
    const admittedCatalog = nativeCatalog
      ? mergePreparedNativeCatalog(catalog, {
          ...catalog,
          entries: [...catalog.entries, ...snapshot.modelCatalog.entries],
          routeVariants: [...catalog.routeVariants, ...snapshot.modelCatalog.routeVariants],
        })
      : (catalog ?? snapshot.modelCatalog);
    // Registry and catalog replacements both invalidate resolution, never prior captures.
    const routeModelResolutionMemo = new Map<string, Promise<Model>>();
    cached = {
      memo: routeModelResolutionMemo,
      models,
      catalog,
      admittedCatalog,
      // Preserve bare configured owners when there are no capability rows to capture.
      capturedSnapshot: hasCatalogFacts
        ? Object.freeze({
            ...snapshot,
            routeModelResolutionMemo,
            capturedModelCatalog: {
              admitted: admittedCatalog,
              published: catalog ?? snapshot.modelCatalog,
            },
            ...(nativeCatalog
              ? { modelCatalog: mergePreparedNativeCatalog(catalog, snapshot.modelCatalog) }
              : {}),
          })
        : snapshot,
    };
    catalogCaptures.set(snapshot, cached);
  }
  const capturedNative = cached.capturedSnapshot;
  // Only a recapture must override previously bound stores with an empty publication.
  if (!models || (!models.size && !snapshot.capturedModelCatalog)) {
    if (capturedNative !== snapshot) {
      copyPreparedModelRuntimeAuthBindings(snapshot, capturedNative);
    }
    return capturedNative;
  }
  const captured: PreparedModelRuntimeSnapshot = Object.freeze({
    ...capturedNative,
    capturedModelCatalog: {
      admitted: cached.admittedCatalog,
      published: cached.catalog ?? snapshot.modelCatalog,
    },
    routeModelResolutionMemo: cached.memo,
    createStores: (publishedModels, selectedModel) =>
      snapshot.createStores(publishedModels ?? models, selectedModel),
  });
  copyPreparedModelRuntimeAuthBindings(snapshot, captured);
  return captured;
}
