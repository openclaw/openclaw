import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { normalizeProviderId, parseModelRef } from "../../agents/model-selection.js";
import {
  type LoadPreparedModelCatalogParams,
  readPreparedModelCatalog,
} from "../../agents/prepared-model-catalog.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ProviderModelRouteAuthRequirement } from "../../plugin-sdk/provider-model-types.js";
import { createProviderModelRoutesResolver } from "../../plugins/provider-model-routes.js";
import { DEFAULT_PROVIDER } from "./shared.js";

export function buildProbeCandidateMap(modelCandidates: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of modelCandidates) {
    const parsed = parseModelRef(raw ?? "", DEFAULT_PROVIDER);
    if (parsed && !map.has(parsed.provider)) {
      map.set(parsed.provider, parsed.model);
    }
  }
  return map;
}

export async function loadProbeModelCatalog(
  scope: Pick<LoadPreparedModelCatalogParams, "config" | "agentId" | "agentDir" | "workspaceDir">,
  providerDiscoveryProviderIds: string[],
): Promise<ModelCatalogEntry[]> {
  return providerDiscoveryProviderIds.length
    ? readPreparedModelCatalog({
        ...scope,
        readOnly: true,
        scopedLiveProviderDiscovery: true,
        providerDiscoveryProviderIds,
      })
    : [];
}

function probePriority(provider: string, modelId: string): number {
  const id = modelId.trim().toLowerCase();
  if (provider !== "anthropic") {
    return 50;
  }
  if (/^claude-haiku-4-5-\d{8}$/.test(id)) {
    return 0;
  }
  if (id === "claude-haiku-4-5") {
    return 1;
  }
  if (id === "claude-sonnet-5" || id.startsWith("claude-sonnet-5-")) {
    return 2;
  }
  if (id === "claude-sonnet-4-6" || id.startsWith("claude-sonnet-4-6-")) {
    return 3;
  }
  if (id.startsWith("claude-sonnet-4-")) {
    return 4;
  }
  if (id.startsWith("claude-3-")) {
    return 100;
  }
  return 50;
}

/** Selects a requested-provider candidate before falling back to its catalog rows. */
export function selectProbeModel(params: {
  provider: string;
  candidates: ReadonlyMap<string, string>;
  catalog: Array<Pick<ModelCatalogEntry, "provider" | "id" | "status">>;
  config?: OpenClawConfig;
  authRequirement?: ProviderModelRouteAuthRequirement;
}): { provider: string; model: string } | null {
  const { provider, candidates, catalog } = params;
  const resolveRoutes = params.authRequirement
    ? createProviderModelRoutesResolver({ provider, config: params.config })
    : undefined;
  const supportsAuth = (modelId: string) => {
    const routes = resolveRoutes?.({ modelId });
    if (routes?.kind === "routes") {
      return routes.routes.some((route) => route.authRequirement === params.authRequirement);
    }
    return routes?.kind !== "incompatible";
  };
  const direct = candidates.get(provider);
  if (direct && supportsAuth(direct)) {
    return { provider, model: direct };
  }
  const fromCatalog = catalog
    .filter(
      (entry) =>
        normalizeProviderId(entry.provider) === provider &&
        entry.status !== "deprecated" &&
        entry.status !== "disabled" &&
        supportsAuth(entry.id),
    )
    .toSorted((a, b) => probePriority(provider, a.id) - probePriority(provider, b.id))[0];
  return fromCatalog ? { provider, model: fromCatalog.id } : null;
}
