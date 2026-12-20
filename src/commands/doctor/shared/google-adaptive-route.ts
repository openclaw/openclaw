import { findNormalizedProviderValue } from "@openclaw/model-catalog-core/provider-id";
import { normalizeGooglePreviewModelId } from "@openclaw/model-catalog-core/provider-model-id-normalize";
import { tryResolveAmbientOwnerAgentId } from "../../../agents/agent-scope-config.js";
import { resolveAgentDir } from "../../../agents/agent-scope.js";
import {
  loadAuthProfileStoreForSecretsRuntime,
  loadAuthProfileStoreForSecretsRuntimeAsync,
} from "../../../agents/auth-profiles/store-runtime.js";
import type { AuthProfileStore } from "../../../agents/auth-profiles/types.js";
import { createModelAuthAvailabilityResolver } from "../../../agents/model-auth-availability.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { collectNestedErrorCandidates } from "../../../infra/error-graph-internal.js";
import { SqliteSnapshotCleanupError } from "../../../infra/sqlite-lifecycle-errors.js";

export type GoogleAdaptiveResolvedRoute = {
  api?: string;
  baseUrl?: string;
  thinkingLevelMap?: Partial<Record<string, string | null>>;
};

export type GoogleAdaptiveRouteResolver = (params: {
  provider: string;
  modelId: string;
  agentId?: string;
  pinnedProfileId?: string;
}) => GoogleAdaptiveResolvedRoute;

export function resolveConfiguredGoogleProviderRoute(
  cfg: OpenClawConfig | undefined,
  provider: string,
  modelId: string,
): GoogleAdaptiveResolvedRoute {
  const providerConfig = findNormalizedProviderValue(cfg?.models?.providers, provider);
  const models = providerConfig?.models;
  const normalizedTarget = normalizeGooglePreviewModelId(modelId).toLowerCase();
  const found = Array.isArray(models)
    ? models.find(
        (entry) =>
          typeof entry?.id === "string" &&
          normalizeGooglePreviewModelId(entry.id).toLowerCase() === normalizedTarget,
      )
    : undefined;
  return {
    api: found?.api ?? providerConfig?.api,
    baseUrl: found?.baseUrl ?? providerConfig?.baseUrl,
    thinkingLevelMap: found?.thinkingLevelMap,
  };
}

export async function preloadGoogleAdaptiveAuthStores(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  agentIds: Iterable<string>,
): Promise<Map<string | undefined, AuthProfileStore>> {
  const stores = new Map<string | undefined, AuthProfileStore>();
  const soleAgentId = tryResolveAmbientOwnerAgentId(cfg);
  const dirsToLoad = new Set<string | undefined>();
  if (soleAgentId) {
    dirsToLoad.add(resolveAgentDir(cfg, soleAgentId, env));
  } else {
    dirsToLoad.add(undefined);
  }
  for (const agentId of agentIds) {
    dirsToLoad.add(resolveAgentDir(cfg, agentId, env));
  }
  for (const agentDir of dirsToLoad) {
    if (stores.has(agentDir)) {
      continue;
    }
    const authStore = await loadAuthProfileStoreForSecretsRuntimeAsync(agentDir, {
      config: cfg,
      externalCli: { mode: "none" },
    }).catch((error: unknown) => {
      if (
        collectNestedErrorCandidates(error).some(
          (failure) => failure instanceof SqliteSnapshotCleanupError,
        )
      ) {
        throw error;
      }
      return undefined;
    });
    if (authStore) {
      stores.set(agentDir, authStore);
    }
  }
  return stores;
}

export function createGoogleAdaptiveRouteResolver(params: {
  cfg: OpenClawConfig | undefined;
  env?: NodeJS.ProcessEnv;
  authStores?: ReadonlyMap<string | undefined, AuthProfileStore>;
}): GoogleAdaptiveRouteResolver {
  const env = params.env ?? process.env;
  const authResolvers = new Map<
    string,
    ReturnType<typeof createModelAuthAvailabilityResolver> | null
  >();

  const getAuthResolver = (
    agentId: string | undefined,
  ): ReturnType<typeof createModelAuthAvailabilityResolver> | null => {
    const cfg = params.cfg;
    if (!cfg) {
      return null;
    }
    const resolvedAgentId = agentId ?? tryResolveAmbientOwnerAgentId(cfg);
    const cacheKey = resolvedAgentId ?? "";
    if (authResolvers.has(cacheKey)) {
      return authResolvers.get(cacheKey) ?? null;
    }
    const agentDir = resolvedAgentId ? resolveAgentDir(cfg, resolvedAgentId, env) : undefined;
    let authStore = params.authStores?.get(agentDir);
    if (!authStore) {
      try {
        authStore = loadAuthProfileStoreForSecretsRuntime(agentDir, { config: cfg });
      } catch (error) {
        if (
          collectNestedErrorCandidates(error).some(
            (failure) => failure instanceof SqliteSnapshotCleanupError,
          )
        ) {
          throw error;
        }
        authResolvers.set(cacheKey, null);
        return null;
      }
    }
    const resolver = createModelAuthAvailabilityResolver({
      cfg,
      agentId: resolvedAgentId,
      agentDir,
      authStore,
      env,
      externalCliProviderIds: [],
    });
    authResolvers.set(cacheKey, resolver);
    return resolver;
  };

  return ({ provider, modelId, agentId, pinnedProfileId }) => {
    const configured = resolveConfiguredGoogleProviderRoute(params.cfg, provider, modelId);
    if (provider !== "google" || !params.cfg) {
      return configured;
    }
    const authResolver = getAuthResolver(agentId);
    if (!authResolver) {
      return configured;
    }
    const evaluation = authResolver.evaluateRuntimeModelAuth(provider, {
      modelId: normalizeGooglePreviewModelId(modelId),
      ...(pinnedProfileId ? { pinnedProfileId, requiredProfileId: pinnedProfileId } : {}),
    });
    if (evaluation.selectedRoute) {
      return {
        api: evaluation.selectedRoute.api,
        baseUrl: evaluation.selectedRoute.baseUrl,
        thinkingLevelMap: configured.thinkingLevelMap,
      };
    }
    return configured;
  };
}
