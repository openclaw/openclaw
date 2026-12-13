import {
  getRuntimeConfigSnapshot,
  getRuntimeConfigSourceSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { DiagnosticWorkerRetainedData } from "../infra/diagnostic-process-types.js";
import { estimateRetainedDataSize } from "../infra/retained-data-size.js";
import {
  captureRemoteModelCatalogStartupSnapshot,
  type ActiveRemoteModelCatalog,
} from "../model-catalog/remote-overlay.js";
import { getPluginRuntimeLoadContext } from "../plugins/runtime/load-context.js";
import { isDeeplyFrozenPlainData } from "../shared/immutable-data.js";
import { measureRuntimeAuthProfileStores } from "./auth-profiles/runtime-snapshots.js";
import type { PreparedModelCatalogWorkerInput } from "./prepared-model-catalog-worker.types.js";
import type { PreparedModelRuntimePluginGeneration } from "./prepared-model-runtime.types.js";

const row = (
  structure: DiagnosticWorkerRetainedData["structure"],
  roots: Iterable<unknown>,
  entries: number,
  counts: Partial<
    Pick<DiagnosticWorkerRetainedData, "generations" | "providers" | "accounts">
  > = {},
): DiagnosticWorkerRetainedData => ({
  structure,
  entries,
  ...counts,
  ...estimateRetainedDataSize(roots),
});

const publishedCensuses = new Map<
  "catalog-remote" | "catalog-metadata",
  { roots: WeakRef<object>[]; rows: readonly DiagnosticWorkerRetainedData[] }
>();

function measurePublishedRoots(
  structure: "catalog-remote" | "catalog-metadata",
  roots: object[],
  measure: () => DiagnosticWorkerRetainedData[],
  isImmutable?: (root: object) => boolean,
): readonly DiagnosticWorkerRetainedData[] {
  const cached = publishedCensuses.get(structure);
  if (
    cached?.roots.length === roots.length &&
    cached.roots.every((root, index) => root.deref() === roots[index])
  ) {
    return cached.rows;
  }
  const rows = measure();
  if (!isImmutable || roots.every(isImmutable)) {
    publishedCensuses.set(structure, { roots: roots.map((root) => new WeakRef(root)), rows });
  } else {
    publishedCensuses.delete(structure);
  }
  return rows;
}

function measureRemoteCatalogs(
  roots: (ActiveRemoteModelCatalog | null)[],
): readonly DiagnosticWorkerRetainedData[] {
  const catalogs = roots.filter((catalog) => catalog !== null);
  return measurePublishedRoots(
    "catalog-remote",
    catalogs,
    () => [
      row(
        "catalog-remote",
        catalogs.map((catalog) => catalog.providers),
        catalogs.reduce(
          (count, catalog) =>
            count +
            Object.values(catalog.providers).reduce(
              (total, provider) => total + provider.models.length,
              0,
            ),
          0,
        ),
        {
          generations: catalogs.length,
          providers: catalogs.reduce(
            (count, catalog) => count + Object.keys(catalog.providers).length,
            0,
          ),
        },
      ),
      row(
        "catalog-pricing",
        catalogs.flatMap((catalog) => [catalog.pricing, catalog.upstreamPricing]),
        catalogs.reduce(
          (count, catalog) =>
            count +
            Object.keys(catalog.pricing).length +
            Object.keys(catalog.upstreamPricing).length,
          0,
        ),
      ),
    ],
    isDeeplyFrozenPlainData,
  );
}

export function measurePreparedCatalogRetainedData(
  generations: Iterable<
    Pick<
      PreparedModelRuntimePluginGeneration,
      | "pluginMetadataSnapshot"
      | "pluginRegistry"
      | "remoteCatalog"
      | "preparedStaticProviderCatalog"
    >
  >,
  request: PreparedModelCatalogWorkerInput | undefined,
  generationConfigs: Iterable<OpenClawConfig> = [],
): DiagnosticWorkerRetainedData[] {
  const live = [...generations];
  const contexts = live.map((entry) => getPluginRuntimeLoadContext(entry.pluginRegistry));
  const configs = new Set([
    getRuntimeConfigSnapshot(),
    getRuntimeConfigSourceSnapshot(),
    ...generationConfigs,
    ...contexts.flatMap((context) =>
      context ? [context.rawConfig, context.config, context.activationSourceConfig] : [],
    ),
  ]);
  configs.delete(null);
  const catalogs = new Set([
    captureRemoteModelCatalogStartupSnapshot(),
    ...live.map((entry) => entry.remoteCatalog),
  ]);
  catalogs.delete(null);
  const metadata = new Set(live.map((entry) => entry.pluginMetadataSnapshot));
  const staticCatalogs = live.flatMap(
    (entry) => entry.preparedStaticProviderCatalog?.entries ?? [],
  );
  const staticProviders = staticCatalogs.flatMap((entry) => Object.values(entry.providerConfigs));
  return [
    row("catalog-index", [], live.length, { generations: live.length }),
    row("catalog-config", configs, configs.size),
    ...measurePublishedRoots("catalog-metadata", [...metadata], () => [
      row("catalog-metadata", metadata, metadata.size),
    ]),
    row("catalog-static", staticProviders, staticProviders.length, {
      providers: staticProviders.length,
    }),
    ...measureRemoteCatalogs([...catalogs]),
    row("catalog-request", request ? [request] : [], request ? 1 : 0),
    ...measureRuntimeAuthProfileStores(),
  ];
}
