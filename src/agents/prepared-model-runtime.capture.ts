import { raceWithTimeout } from "@openclaw/retry";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { Model } from "../llm/types.js";
import { findModelInCatalog } from "./model-catalog-lookup.js";
import { MODEL_CATALOG_WAIT_MS } from "./model-catalog-timeouts.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import {
  bindPreparedModelRuntimeAuth,
  copyPreparedModelRuntimeAuthBindings,
  getPreparedModelRuntimePolicyConfigReader,
} from "./prepared-model-runtime-auth.js";
import {
  createPreparedModelRuntimeSnapshotBorrow,
  getPreparedModelRuntimeBorrowedSnapshot,
  getPreparedModelRuntimePluginGeneration,
  withPreparedModelRuntimePluginGenerationScope,
} from "./prepared-model-runtime-generation-scope.js";
import { mergePreparedNativeCatalog } from "./prepared-model-runtime.catalog-publication.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";

const catalogCaptures = new WeakMap<
  PreparedModelRuntimeSnapshot,
  {
    models: ReadonlyMap<string, readonly Model[]> | undefined;
    catalog: ModelCatalogSnapshot | undefined;
    capturedCatalog: NonNullable<PreparedModelRuntimeSnapshot["capturedModelCatalog"]>;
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
  source:
    | Pick<
        PreparedModelRuntimeSnapshot,
        "readPublishedModels" | "readFullModelCatalog" | "readPendingModelListing"
      >
    | undefined,
): PreparedModelRuntimeSnapshot {
  const models = source?.readPublishedModels?.();
  const catalog = source?.readFullModelCatalog?.();
  const pendingListing = source?.readPendingModelListing?.();
  let cached = catalogCaptures.get(snapshot);
  if (
    !cached ||
    cached.models !== models ||
    cached.catalog !== catalog ||
    cached.capturedCatalog.pendingListing !== pendingListing
  ) {
    const nativeCatalog =
      catalog &&
      (catalog.entries.some((entry) => entry.nativeRuntime) ||
        catalog.routeVariants.some((entry) => entry.nativeRuntime));
    const shouldCaptureCatalog =
      pendingListing !== undefined ||
      (catalog &&
        (catalog.entries.length > 0 ||
          catalog.routeVariants.length > 0 ||
          snapshot.modelCatalog.entries.length > 0 ||
          snapshot.modelCatalog.routeVariants.length > 0));
    const admittedCatalog = nativeCatalog
      ? mergePreparedNativeCatalog(catalog, {
          ...catalog,
          entries: [...catalog.entries, ...snapshot.modelCatalog.entries],
          routeVariants: [...catalog.routeVariants, ...snapshot.modelCatalog.routeVariants],
        })
      : (catalog ?? snapshot.modelCatalog);
    const capturedCatalog = {
      admitted: admittedCatalog,
      published: catalog ?? snapshot.modelCatalog,
      pendingListing,
    };
    cached = {
      models,
      catalog,
      capturedCatalog,
      capturedSnapshot: shouldCaptureCatalog
        ? Object.freeze({
            ...snapshot,
            capturedModelCatalog: capturedCatalog,
            ...(nativeCatalog
              ? { modelCatalog: mergePreparedNativeCatalog(catalog, snapshot.modelCatalog) }
              : {}),
          })
        : snapshot,
      memo: cached && cached.models === models ? cached.memo : new Map(),
    };
    catalogCaptures.set(snapshot, cached);
  }
  const capturedNative = cached.capturedSnapshot;
  if (!models?.size) {
    if (capturedNative !== snapshot) {
      copyPreparedModelRuntimeAuthBindings(snapshot, capturedNative);
    }
    return capturedNative;
  }
  const captured: PreparedModelRuntimeSnapshot = Object.freeze({
    ...capturedNative,
    capturedModelCatalog: cached.capturedCatalog,
    readPublishedModels: () => models,
    routeModelResolutionMemo: cached.memo,
    createStores: (publishedModels, selectedModel) =>
      snapshot.createStores(publishedModels ?? models, selectedModel),
  });
  copyPreparedModelRuntimeAuthBindings(snapshot, captured);
  return captured;
}

export async function waitForSelectedModelListing(
  provider: string,
  model: string,
  configured: ModelCatalogEntry[],
  signal?: AbortSignal,
) {
  const generation = getPreparedModelRuntimePluginGeneration();
  const admitted = generation && getPreparedModelRuntimeBorrowedSnapshot(generation);
  const catalog = admitted?.capturedModelCatalog;
  const pending = catalog?.pendingListing?.(provider);
  if (!generation || !admitted || !catalog || !pending) {
    return undefined;
  }
  const entry =
    findModelInCatalog(catalog.admitted.entries, provider, model) ??
    findModelInCatalog(configured, provider, model);
  if (
    entry?.reasoning !== undefined &&
    (!entry.nativeRuntime || entry.nativeRuntime === "openclaw")
  ) {
    return undefined;
  }
  const listing = await raceWithTimeout(pending, MODEL_CATALOG_WAIT_MS, () => undefined, {
    signal,
    ref: false,
  });
  if (!listing) {
    throw new Error("The model list is still loading. Try again in a moment.");
  }
  const snapshot = capturePreparedModelRuntimeCatalog(admitted, {
    readFullModelCatalog: () => listing.catalog,
    readPublishedModels: () => listing.runtimeModels,
  });
  return async <T>(run: () => Promise<T>) => {
    const borrow = createPreparedModelRuntimeSnapshotBorrow(snapshot);
    try {
      return await withPreparedModelRuntimePluginGenerationScope(generation, run, borrow.read);
    } finally {
      borrow.close();
    }
  };
}

/** Shared model inventory never replaces a caller's admitted live-versus-scoped policy. */
export function withPreparedModelRuntimePolicyConfig(
  snapshot: PreparedModelRuntimeSnapshot,
  readPolicyConfig: (() => OpenClawConfig) | undefined,
): PreparedModelRuntimeSnapshot {
  if (getPreparedModelRuntimePolicyConfigReader(snapshot) === readPolicyConfig) {
    return snapshot;
  }
  const captured = Object.freeze({ ...snapshot });
  copyPreparedModelRuntimeAuthBindings(snapshot, captured);
  bindPreparedModelRuntimeAuth(captured, { readPolicyConfig });
  return captured;
}

export function stampPreparedModelRuntimeSnapshotConfig(
  snapshot: PreparedModelRuntimeSnapshot,
  config: OpenClawConfig,
  readPolicyConfig: (() => OpenClawConfig) | undefined,
): PreparedModelRuntimeSnapshot {
  if (
    snapshot.config === config &&
    getPreparedModelRuntimePolicyConfigReader(snapshot) === readPolicyConfig
  ) {
    return snapshot;
  }
  const stamped = Object.freeze({ ...snapshot, config });
  copyPreparedModelRuntimeAuthBindings(snapshot, stamped);
  bindPreparedModelRuntimeAuth(stamped, { readPolicyConfig });
  return stamped;
}
