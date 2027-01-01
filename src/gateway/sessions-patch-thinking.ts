import { findModelCatalogEntry } from "../agents/model-catalog-lookup.js";
import { selectModelCatalogRuntimeEntry } from "../agents/model-catalog-view.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { normalizeCatalogRouteBaseUrl } from "../agents/model-compat-catalog.js";
import { resolveThinkingProfile } from "../auto-reply/thinking.js";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createProviderModelCatalogIdNormalizer } from "../plugins/provider-model-routes.js";

export function selectSessionThinkingCatalogEntry(
  cfg: OpenClawConfig,
  logical: ModelCatalogEntry,
  runtimeId: string,
  { entry, variants }: ReturnType<typeof selectModelCatalogRuntimeEntry>,
): ModelCatalogEntry {
  if (runtimeId !== "openclaw" || logical.nativeRuntime || entry.nativeRuntime) {
    return entry;
  }
  const provider = resolveMergedModelProviderConfig(cfg, logical.provider);
  if (!provider) {
    return entry;
  }
  const model = findConfiguredProviderModel(
    provider,
    logical.provider,
    logical.id,
    createProviderModelCatalogIdNormalizer(logical.provider),
  );
  const endpoint = normalizeCatalogRouteBaseUrl(model?.baseUrl?.trim() || provider.baseUrl?.trim());
  if (!endpoint) {
    return entry;
  }
  const api = model?.api ?? provider.api;
  const matches = (route: ModelCatalogEntry) =>
    (!api || route.api === api) && normalizeCatalogRouteBaseUrl(route.baseUrl) === endpoint;
  return variants.find(matches) ?? (matches(logical) ? logical : entry);
}

export function resolveSessionPatchThinkingProfile(params: {
  cfg: OpenClawConfig;
  provider: string;
  model: string;
  agentRuntime: string;
  catalog: ModelCatalogSnapshot | undefined;
}): ReturnType<typeof resolveThinkingProfile> {
  const { provider, model, agentRuntime } = params;
  const catalog = params.catalog?.entries;
  const logical = catalog
    ? findModelCatalogEntry(catalog, { provider, modelId: model })
    : undefined;
  const selected =
    logical && params.catalog
      ? selectSessionThinkingCatalogEntry(
          params.cfg,
          logical,
          agentRuntime,
          selectModelCatalogRuntimeEntry({
            entry: logical,
            routeVariants: params.catalog.routeVariants,
            runtimeId: agentRuntime,
          }),
        )
      : undefined;
  return resolveThinkingProfile({
    provider,
    model,
    catalog: selected ? [selected] : catalog,
    agentRuntime,
    configuredReasoning: logical?.configuredReasoning ?? logical?.reasoning,
  });
}
