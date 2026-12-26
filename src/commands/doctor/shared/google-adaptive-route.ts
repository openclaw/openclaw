import {
  isGoogleGemini25ThinkingBudgetModel,
  isGoogleThinkingLevelModel,
} from "@openclaw/ai/internal/google-model-family";
import { findNormalizedProviderValue } from "@openclaw/model-catalog-core/provider-id";
import { normalizeGooglePreviewModelId } from "@openclaw/model-catalog-core/provider-model-id-normalize";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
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

type GoogleAdaptiveResolvedRoute = {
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

function resolveConfiguredGoogleProviderRoute(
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

const GOOGLE_ADAPTIVE_MIGRATION_PROVIDERS = new Set([
  "google",
  "google-vertex",
  "google-gemini-cli",
]);

function stripGoogleModelPrefixes(modelId: string): string {
  return normalizeLowercaseStringOrEmpty(modelId)
    .replace(/^(?:google|google-vertex|google-gemini-cli)\//u, "")
    .replace(/^models\//u, "");
}

function isOfficialGoogleAiStudioBaseUrl(baseUrl?: string | null): boolean {
  const trimmed = typeof baseUrl === "string" ? baseUrl.trim().replace(/\/+$/u, "") : "";
  if (!trimmed) {
    return true;
  }
  const normalized = trimmed.toLowerCase();
  return (
    normalized === "https://generativelanguage.googleapis.com" ||
    normalized === "https://generativelanguage.googleapis.com/v1beta"
  );
}

const GOOGLE_GENERATE_CONTENT_APIS = new Set([
  "google-generative-ai",
  "google-vertex",
  "google-gemini-cli",
]);

function usesPriorLoweredHighRoute(params: {
  provider: string;
  isGemma4: boolean;
  api?: string | null;
  baseUrl?: string | null;
}): boolean {
  const explicitApi = normalizeLowercaseStringOrEmpty(params.api);
  if (explicitApi) {
    return !GOOGLE_GENERATE_CONTENT_APIS.has(explicitApi);
  }
  return (
    params.provider === "google" &&
    !params.isGemma4 &&
    isOfficialGoogleAiStudioBaseUrl(params.baseUrl)
  );
}

export function resolveRemovedGoogleAdaptiveThinkingLevel(params: {
  provider?: string | null;
  modelId?: string | null;
  api?: string | null;
  baseUrl?: string | null;
  thinkingLevelMap?: Partial<Record<string, string | null>> | null;
}): "minimal" | "medium" | "high" | undefined {
  const provider = normalizeLowercaseStringOrEmpty(params.provider);
  if (provider && !GOOGLE_ADAPTIVE_MIGRATION_PROVIDERS.has(provider)) {
    return undefined;
  }
  const bareModelId = stripGoogleModelPrefixes(params.modelId ?? "");
  if (!bareModelId || isGoogleGemini25ThinkingBudgetModel(bareModelId)) {
    return undefined;
  }
  const isGemma4 = /^gemma-4(?:[-.]|$)/.test(bareModelId);
  const isHelium = /^gemini-(?:4-)?helium(?:-|$)/.test(bareModelId);
  const isRemovedGemini =
    isHelium ||
    isGoogleThinkingLevelModel({
      id: bareModelId,
      thinkingLevelMap: params.thinkingLevelMap,
    });
  if (!isGemma4 && !isRemovedGemini) {
    return undefined;
  }
  let target: "minimal" | "medium" | "high";
  if (
    usesPriorLoweredHighRoute({
      provider,
      isGemma4,
      api: params.api,
      baseUrl: params.baseUrl,
    })
  ) {
    target = "high";
  } else if (isGemma4) {
    target = "high";
  } else if (
    isHelium ||
    /^gemini-4-(?:neon|hydrogen)(?:-|$)/.test(bareModelId) ||
    /^gemini-3(?:\.1)?-pro(?:-|$)/.test(bareModelId) ||
    /^gemini-3(?:\.1)?-flash(?:-preview)?$/.test(bareModelId) ||
    /^gemini-(?:pro|flash)-latest$/.test(bareModelId)
  ) {
    target = "high";
  } else if (/^gemini-(?:3\.[15]-flash-lite|flash-lite-latest)(?:-|$)/.test(bareModelId)) {
    target = "minimal";
  } else {
    target = "medium";
  }
  if (params.thinkingLevelMap?.[target] === null) {
    if (params.thinkingLevelMap?.medium !== null) {
      return "medium";
    }
    if (params.thinkingLevelMap?.high !== null) {
      return "high";
    }
  }
  return target;
}
