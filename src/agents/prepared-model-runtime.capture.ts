import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { Model } from "../llm/types.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import { modelTransportRoutesMatch } from "./model-compat-catalog.js";
import {
  bindPreparedModelRuntimeAuth,
  copyPreparedModelRuntimeAuthBindings,
  getPreparedModelRuntimePolicyConfigReader,
} from "./prepared-model-runtime-auth.js";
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

export function readCapturedPreparedModelRuntimeCatalog(
  snapshot: PreparedModelRuntimeSnapshot,
): ModelCatalogSnapshot | undefined {
  return snapshot.capturedModelCatalog?.admitted;
}

export function resolvePreparedModelRoute(
  runtime: PreparedModelRuntimeSnapshot | undefined,
  ref: { provider: string; model: string },
) {
  const matchesSelectedModel = (entry: { provider: string; id: string }) =>
    entry.provider === ref.provider && entry.id === ref.model;
  const declared = runtime?.modelCatalog.entries.find(matchesSelectedModel);
  const catalog = runtime && readCapturedPreparedModelRuntimeCatalog(runtime);
  const captured = catalog?.entries.find(
    (entry) =>
      matchesSelectedModel(entry) &&
      modelTransportRoutesMatch(entry, declared ?? {}, runtime?.metadataSnapshot?.owners),
  );
  return {
    matchesSelectedModel,
    catalog,
    captured,
    declared,
    chat: captured?.inference?.chat ?? declared?.inference?.chat,
  };
}

export function readAdmittedPublishedModelCatalog(
  snapshot: PreparedModelRuntimeSnapshot,
): ModelCatalogSnapshot | undefined {
  return snapshot.capturedModelCatalog?.published;
}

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
    // Resolution consumes both the published models and catalog-only facts.
    // A replacement of either must leave existing runs on their original memo.
    const routeModelResolutionMemo = new Map<string, Promise<Model>>();
    cached = {
      memo: routeModelResolutionMemo,
      models,
      catalog,
      admittedCatalog,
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
  if (!models) {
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
