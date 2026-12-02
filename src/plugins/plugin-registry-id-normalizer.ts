import { getInstalledPluginIndexFacts } from "./installed-plugin-index-facts.js";
import type { InstalledPluginIndex } from "./installed-plugin-index.js";
import { loadPluginManifestRegistryForInstalledIndex } from "./manifest-registry-installed.js";
import type { PluginManifestRegistry } from "./manifest-registry.js";
import { readPackEntryAlias } from "./pack-entry-alias.js";
import { createPluginManifestIdNormalizer } from "./plugin-manifest-id-normalizer.js";

/** Inputs used to resolve aliases for installed plugin ids. */
export type PluginRegistryIdNormalizerOptions = {
  manifestRegistry?: PluginManifestRegistry;
  lookUpTable?: Pick<{ manifestRegistry: PluginManifestRegistry }, "manifestRegistry">;
};

/** Creates a normalizer that maps provider/channel/catalog aliases back to plugin ids. */
export function createPluginRegistryIdNormalizer(
  index: InstalledPluginIndex,
  options: PluginRegistryIdNormalizerOptions = {},
): (pluginId: string) => string {
  const registry =
    options.lookUpTable?.manifestRegistry ??
    options.manifestRegistry ??
    loadPluginManifestRegistryForInstalledIndex({
      index,
      includeDisabled: true,
    });
  // Immutable inventories own alias facts; manifest projections retain separate answers.
  const facts = getInstalledPluginIndexFacts(index);
  const cached = facts?.idNormalizers?.get(registry);
  if (cached) {
    return cached;
  }
  const persistedAliases = new Map(
    registry.plugins.flatMap((plugin) => {
      const alias = readPackEntryAlias(plugin);
      return alias
        ? [[plugin.source, { id: plugin.id, alias, rootDir: plugin.rootDir }] as const]
        : [];
    }),
  );
  const normalize = createPluginManifestIdNormalizer(
    registry,
    index.plugins.map((row) => {
      const entry = row.source && persistedAliases.get(row.source);
      return entry && row.rootDir === entry.rootDir && row.pluginId === entry.alias
        ? entry.id
        : row.pluginId;
    }),
  );
  if (facts) {
    (facts.idNormalizers ??= new WeakMap()).set(registry, normalize);
  }
  return normalize;
}
