import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { resolveBundledProviderPolicySurface } from "../plugins/provider-public-artifacts.js";
import { modelOutputLimitSource, recordModelOutputLimit } from "./model-provider-rows.js";
import type { ModelDefinitionConfig, ModelProviderConfig, OpenClawConfig } from "./types.js";

export function normalizeProviderConfigForConfigDefaults(params: {
  provider: string;
  providerConfig: ModelProviderConfig;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  resolveCatalogModel?: (
    id: string,
  ) => Partial<Pick<ModelDefinitionConfig, "maxTokens" | "api" | "baseUrl">> | undefined;
}): ModelProviderConfig {
  const normalize = resolveBundledProviderPolicySurface(params.provider, {
    manifestRegistry: params.manifestRegistry,
  })?.normalizeConfig;
  if (!normalize) {
    return params.providerConfig;
  }
  const limits = (params.providerConfig.models ?? []).map((model) => ({
    value: model.maxTokens,
    source: modelOutputLimitSource(model),
  }));
  const normalized = normalize({
    provider: params.provider,
    providerConfig: params.providerConfig,
  });
  if (!normalized) {
    return params.providerConfig;
  }
  // Bundled normalizers map rows in order, including ID aliases and duplicates.
  for (const [index, model] of (normalized.models ?? []).entries()) {
    const prior = limits[index];
    if (!prior || model === params.providerConfig.models[index]) {
      continue;
    }
    if (model.maxTokens === prior.value) {
      recordModelOutputLimit(model, prior.source);
      continue;
    }
    const catalog = params.resolveCatalogModel?.(model.id);
    recordModelOutputLimit(
      model,
      model.maxTokens === params.providerConfig.maxTokens
        ? { maxTokens: model.maxTokens, source: "configured" }
        : catalog?.maxTokens !== undefined && model.maxTokens === catalog.maxTokens
          ? {
              maxTokens: catalog.maxTokens,
              source: "discovered",
              route: {
                api: catalog.api ?? model.api ?? normalized.api,
                baseUrl: catalog.baseUrl ?? model.baseUrl ?? normalized.baseUrl,
              },
            }
          : {},
    );
  }
  return normalized;
}

export function applyProviderConfigDefaultsForConfig(params: {
  provider: string;
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  loadManifestRegistry?: () => Pick<PluginManifestRegistry, "plugins"> | undefined;
}): OpenClawConfig {
  return (
    resolveBundledProviderPolicySurface(params.provider, {
      manifestRegistry: params.manifestRegistry,
      loadManifestRegistry: params.loadManifestRegistry,
    })?.applyConfigDefaults?.({
      provider: params.provider,
      config: params.config,
      env: params.env,
    }) ?? params.config
  );
}
