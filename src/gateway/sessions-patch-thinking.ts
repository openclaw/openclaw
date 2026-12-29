import { findModelCatalogEntry } from "../agents/model-catalog-lookup.js";
import { selectModelCatalogRuntimeEntry } from "../agents/model-catalog-view.js";
import type { ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { modelTransportRoutesPhysicallyMatch } from "../agents/model-compat-catalog.js";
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
  const runtime =
    logical && params.catalog
      ? selectModelCatalogRuntimeEntry({
          entry: logical,
          routeVariants: params.catalog.routeVariants,
          runtimeId: agentRuntime,
        })
      : undefined;
  // A discovered API route can precede the configured endpoint in the same runtime.
  const selected =
    agentRuntime === "openclaw" &&
    logical?.baseUrl &&
    !logical.nativeRuntime &&
    !runtime?.entry.nativeRuntime
      ? (runtime?.variants.find((route) => modelTransportRoutesPhysicallyMatch(route, logical)) ??
        logical)
      : runtime?.entry;
  return resolveThinkingProfile({
    provider,
    model,
    catalog: selected ? [selected] : catalog,
    agentRuntime,
    configuredReasoning: logical?.configuredReasoning ?? logical?.reasoning,
  });
}
