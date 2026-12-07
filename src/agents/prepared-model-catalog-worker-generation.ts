import { normalizePluginsConfig } from "../plugins/config-state.js";
import { isManifestPluginAvailableForControlPlane } from "../plugins/manifest-contract-eligibility.js";
import { restorePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { restoreProfileDefaultBindings } from "../plugins/provider-manifest-defaults.js";
import type { ProfileDefaultSource } from "../plugins/provider-manifest-defaults.types.js";
import { manifestPluginResolvesRuntimeModelCatalogAugment } from "../plugins/providers.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import type { PreparedModelCatalogWorkerInput } from "./prepared-model-catalog-worker.types.js";
import {
  ownPreparedPluginGeneration,
  retainPreparedPluginRegistry,
} from "./prepared-model-runtime.plugin-lifetime.js";
import { PreparedModelRuntimeBuildResources } from "./prepared-model-runtime.resources.js";
import type { PreparedModelRuntimePluginGeneration } from "./prepared-model-runtime.types.js";

export type WorkerGeneration = {
  config: Readonly<{
    runtime: PreparedModelCatalogWorkerInput["input"]["config"];
    source: PreparedModelCatalogWorkerInput["sourceConfigForSecrets"];
  }>;
  pluginGeneration: Omit<
    PreparedModelRuntimePluginGeneration,
    "inlineProviderModels" | "configuredCatalogEntries"
  > & { pluginRegistry: PluginRegistry };
  profileDefaultSources: readonly ProfileDefaultSource[];
  pluginIds: ReadonlySet<string>;
  plannedPluginIds: ReadonlySet<string>;
  staticProviderIds: ReadonlySet<string>;
  release: () => void | Promise<void>;
};

export async function prepareWorkerGeneration(
  value: PreparedModelCatalogWorkerInput,
  config: WorkerGeneration["config"],
  previous?: WorkerGeneration,
  pluginIds?: readonly string[],
): Promise<WorkerGeneration> {
  // Rediscovery under agent workspaces or runtime activation overlays loses the owner's
  // metadata generation. Its source/built artifact selection must survive reconstruction too.
  const profileDefaultSources =
    previous?.profileDefaultSources ??
    Object.freeze((value.profileDefaultSources ?? []).map((source) => Object.freeze(source)));
  if (!previous) {
    restoreProfileDefaultBindings(
      profileDefaultSources,
      value.metadataProfileDefaultBindings ?? [],
    );
  }
  const metadata =
    previous?.pluginGeneration.pluginMetadataSnapshot ??
    restorePluginMetadataSnapshot(value.pluginMetadataSnapshot);
  // The parent owns native harness observations; this worker owns provider catalog hooks.
  // An empty eligible set stays empty instead of reopening unscoped plugin discovery.
  const normalizedConfig = normalizePluginsConfig(config.runtime.plugins);
  const basePluginIds =
    pluginIds ??
    (previous && [...previous.pluginIds]) ??
    metadata.plugins
      .filter(
        (plugin) =>
          manifestPluginResolvesRuntimeModelCatalogAugment(plugin) &&
          isManifestPluginAvailableForControlPlane({
            snapshot: metadata,
            plugin,
            config: config.runtime,
            normalizedConfig,
            ...(value.input.env ? { env: value.input.env } : {}),
          }),
      )
      .map((plugin) => plugin.id)
      .toSorted((left, right) => left.localeCompare(right));
  await using resources = new PreparedModelRuntimeBuildResources(retainPreparedPluginRegistry);
  // A remote refresh changes derived catalogs, not the registered module's state.
  // Retain the same registry before retiring the predecessor's catalog generation.
  const pluginRegistry =
    previous && !pluginIds
      ? previous.pluginGeneration.pluginRegistry
      : await resources.load(
          {
            ...value.input,
            config: config.runtime,
            metadataSnapshot: metadata,
            preferBuiltPluginArtifacts: value.preferBuiltPluginArtifacts,
            basePluginIds,
            reusableRegistry: previous?.pluginGeneration.pluginRegistry,
            purpose: "model-catalog",
          },
          () => {},
        );
  const pluginGeneration = Object.freeze({
    // Configured model facts arrive with each request; retaining host-only projections here
    // duplicates those rows for every workspace without contributing to discovery.
    ...previous?.pluginGeneration,
    remoteCatalog: value.remoteCatalog,
    pluginMetadataSnapshot: metadata,
    pluginRegistry,
    preparedStaticProviderCatalog: undefined,
    preferBuiltPluginArtifacts: value.preferBuiltPluginArtifacts,
  });
  return {
    config,
    pluginGeneration,
    profileDefaultSources,
    pluginIds: new Set([...basePluginIds, ...pluginRegistry.plugins.map((plugin) => plugin.id)]),
    // Scope growth preserves admission facts. A remote catalog replacement must
    // replan, because refreshed manifest rows can change which owners need runtime.
    plannedPluginIds: previous && pluginIds ? previous.plannedPluginIds : new Set(),
    staticProviderIds: previous?.staticProviderIds ?? new Set(),
    release: ownPreparedPluginGeneration(pluginGeneration).retain(),
  };
}
