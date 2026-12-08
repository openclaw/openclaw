import type { ModelCatalogCompatConfig } from "@openclaw/model-catalog-core/model-catalog-types";

/** Host-captured scalar defaults; credentials and transport settings are never included. */
export type ProviderManifestModelDefaults = Readonly<{
  models: readonly Readonly<{
    id: string;
    compat: Readonly<{
      defaultThinkingLevel: NonNullable<ModelCatalogCompatConfig["defaultThinkingLevel"]>;
    }>;
  }>[];
}>;

export type PluginManifestModelDefaults = Readonly<Record<string, ProviderManifestModelDefaults>>;

/** Identity of the generated association selected by the admitted manifest owner. */
export type ProfileDefaultSource = Readonly<{
  profileId: string;
  pluginId: string;
  providerCatalogEntry: string;
  provider: string;
  model: string;
  defaultThinkingLevel: string;
}>;

/** Private worker transfer: target shares identity with its row in the same cloned graph. */
export type ProfileDefaultBinding = Readonly<{
  target: ModelCatalogCompatConfig;
  sourceIndex: number;
}>;
