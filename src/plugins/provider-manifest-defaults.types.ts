import type { ModelCatalogCompatConfig } from "@openclaw/model-catalog-core/model-catalog-types";

export type ProviderManifestModelDefaults = Readonly<{
  models: readonly Readonly<{
    id: string;
    compat: Readonly<{
      defaultThinkingLevel: NonNullable<ModelCatalogCompatConfig["defaultThinkingLevel"]>;
    }>;
  }>[];
}>;

export type PluginManifestModelDefaults = Readonly<Record<string, ProviderManifestModelDefaults>>;

export type ProfileDefaultSource = Readonly<{
  profileId: string;
  pluginId: string;
  providerCatalogEntry?: string;
  packagedProviderCatalogEntry?: string;
  provider: string;
  model: string;
  scope?: "catalog";
  defaultThinkingLevel: string;
}>;

export type ProfileDefaultBinding = Readonly<{
  target: ModelCatalogCompatConfig;
  sourceIndex: number;
}>;
