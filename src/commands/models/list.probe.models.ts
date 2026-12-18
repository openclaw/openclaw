import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";
import { resolveProviderModelAuthPolicy } from "../../agents/model-auth-policy.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { normalizeProviderId, parseModelRef } from "../../agents/model-selection.js";
import {
  type LoadPreparedModelCatalogParams,
  readPreparedModelCatalog,
} from "../../agents/prepared-model-catalog.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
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
  excludedProfiles: ReadonlyMap<string, readonly string[]> = new Map(),
): Promise<ModelCatalogEntry[]> {
  const groups = new Map<string, { providers: string[]; excluded: readonly string[] }>();
  for (const provider of providerDiscoveryProviderIds) {
    const excluded = excludedProfiles.get(normalizeProviderId(provider)) ?? [];
    const key = JSON.stringify(excluded.toSorted());
    const group = groups.get(key) ?? { providers: [], excluded };
    group.providers.push(provider);
    groups.set(key, group);
  }
  const catalog: ModelCatalogEntry[] = [];
  for (const { providers, excluded } of groups.values()) {
    catalog.push(
      ...(await readPreparedModelCatalog({
        ...scope,
        readOnly: true,
        scopedLiveProviderDiscovery: true,
        providerDiscoveryProviderIds: providers,
        ...(excluded.length ? { providerDiscoveryExcludedProfileIds: excluded } : {}),
      })),
    );
  }
  return catalog;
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

export function selectProbeModel(params: {
  provider: string;
  candidates: ReadonlyMap<string, string>;
  catalog: Array<Pick<ModelCatalogEntry, "provider" | "id" | "status">>;
  config?: OpenClawConfig;
  profile?: AuthProfileCredential;
}): { provider: string; model: string } | null {
  const { provider, candidates, catalog, profile } = params;
  const direct = candidates.get(provider);
  if (direct) {
    return { provider, model: direct };
  }
  const resolveRoutes = profile
    ? createProviderModelRoutesResolver({ provider, config: params.config })
    : undefined;
  const authRequirement = profile
    ? resolveProviderModelAuthPolicy({
        provider,
        mode: profile.type,
        authFlow: profile.type === "oauth" ? profile.authFlow : undefined,
      }).authRequirement
    : undefined;
  const fromCatalog = catalog
    .filter(
      (entry) =>
        normalizeProviderId(entry.provider) === provider &&
        entry.status !== "deprecated" &&
        entry.status !== "disabled",
    )
    .filter((entry) => {
      if (!resolveRoutes) {
        return true;
      }
      const resolution = resolveRoutes({ modelId: entry.id });
      return (
        resolution?.kind !== "routes" ||
        resolution.routes.some((route) => route.authRequirement === authRequirement)
      );
    })
    .toSorted((a, b) => probePriority(provider, a.id) - probePriority(provider, b.id))[0];
  return fromCatalog ? { provider, model: fromCatalog.id } : null;
}
