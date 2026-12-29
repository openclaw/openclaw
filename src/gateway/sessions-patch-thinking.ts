import { findModelCatalogEntry } from "../agents/model-catalog-lookup.js";
import { selectModelCatalogRuntimeEntry } from "../agents/model-catalog-view.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { normalizeCatalogRouteBaseUrl } from "../agents/model-compat-catalog.js";
import { resolveThinkingProfile } from "../auto-reply/thinking.js";

export function selectSessionThinkingCatalogEntry(
  logical: ModelCatalogEntry,
  runtimeId: string,
  { entry, variants }: ReturnType<typeof selectModelCatalogRuntimeEntry>,
): ModelCatalogEntry {
  if (runtimeId !== "openclaw" || logical.nativeRuntime || entry.nativeRuntime) {
    return entry;
  }
  const endpoint = normalizeCatalogRouteBaseUrl(logical.baseUrl);
  if (!endpoint) {
    return entry;
  }
  return (
    variants.find(
      (route) =>
        route.api === logical.api && normalizeCatalogRouteBaseUrl(route.baseUrl) === endpoint,
    ) ?? logical
  );
}

export function resolveSessionPatchThinkingProfile(params: {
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
