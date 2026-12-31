import { findModelCatalogEntry } from "../agents/model-catalog-lookup.js";
import { selectModelCatalogRuntimeEntry } from "../agents/model-catalog-view.js";
import type { ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { modelTransportRoutesMatch } from "../agents/model-compat-catalog.js";
import { resolveThinkingProfile } from "../auto-reply/thinking.js";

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
      ? selectModelCatalogRuntimeEntry({
          entry: logical,
          routeVariants: params.catalog.routeVariants,
          runtimeId: agentRuntime,
        }).entry
      : undefined;
  // The run side ignores discovered variants for another endpoint on the configured
  // transport; sessions.patch must validate thinking levels against the same endpoint.
  const configuredRouteEntry =
    selected &&
    logical &&
    agentRuntime === "openclaw" &&
    !modelTransportRoutesMatch(selected, logical)
      ? (params.catalog?.routeVariants.find((variant) =>
          modelTransportRoutesMatch(variant, logical),
        ) ?? logical)
      : selected;
  return resolveThinkingProfile({
    provider,
    model,
    catalog: configuredRouteEntry ? [configuredRouteEntry] : catalog,
    agentRuntime,
    configuredReasoning: logical?.configuredReasoning ?? logical?.reasoning,
  });
}
