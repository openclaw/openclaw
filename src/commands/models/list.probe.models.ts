import { resolveNativeModelPrimary } from "../../agents/agent-scope-config.js";
import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";
import { resolveProviderModelAuthPolicy } from "../../agents/model-auth-policy.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { modelKey } from "../../agents/model-ref-shared.js";
import {
  buildModelAliasIndex,
  resolveConfiguredModelFallbacks,
  resolveConfiguredModelRef,
  resolveModelRefFromString,
} from "../../agents/model-selection-resolve.js";
import { normalizeProviderId, parseModelRef } from "../../agents/model-selection.js";
import {
  type LoadPreparedModelCatalogParams,
  readPreparedModelCatalog,
} from "../../agents/prepared-model-catalog.js";
import { readUtilityModelSetting } from "../../agents/utility-model-setting.js";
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

export function selectProbeModel(params: {
  provider: string;
  candidates: ReadonlyMap<string, string>;
  catalog: Array<Pick<ModelCatalogEntry, "provider" | "id" | "status">>;
  config?: OpenClawConfig;
  profile?: AuthProfileCredential;
  rejectedSetupModel?: string;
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
  const models = catalog.filter((entry) => normalizeProviderId(entry.provider) === provider);
  if (!models.length && params.rejectedSetupModel) {
    const saved = parseModelRef(params.rejectedSetupModel, DEFAULT_PROVIDER);
    if (saved?.provider === provider) {
      models.push({ provider, id: saved.model });
    }
  }
  const fromCatalog = models
    .filter((entry) => entry.status !== "deprecated" && entry.status !== "disabled")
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

export function resolveChatModelRefs(cfg: OpenClawConfig, agentId: string): string[] {
  const selection = {
    cfg,
    agentId,
    defaultProvider: DEFAULT_PROVIDER,
    allowPluginNormalization: false,
  };
  const aliasIndex = buildModelAliasIndex(selection);
  const primary = resolveNativeModelPrimary(cfg, agentId)
    ? resolveConfiguredModelRef(selection)
    : undefined;
  const utility = readUtilityModelSetting(cfg, agentId);
  const candidates = [
    ...resolveConfiguredModelFallbacks(selection),
    ...(utility.kind === "explicit" ? [utility.modelRef] : []),
    ...(utility.kind !== "disabled" ? utility.fallbacks : []),
  ].flatMap((raw) => {
    const resolved = resolveModelRefFromString({ ...selection, raw, aliasIndex });
    return resolved ? [modelKey(resolved.ref.provider, resolved.ref.model)] : [];
  });
  return primary ? [modelKey(primary.provider, primary.model), ...candidates] : candidates;
}
