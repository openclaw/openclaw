import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { Model } from "../../llm/types.js";
import { createProviderModelNormalizationHooks } from "../../plugins/provider-model-normalization.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { externalCliDiscoveryForProviderAuth } from "../auth-profiles/external-cli-discovery.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { createSelectedAuthProfileUnavailableError } from "../auth-profiles/selection-error.js";
import { loadAuthProfileStoreForRuntimeAsync } from "../auth-profiles/store-runtime.js";
import type { AuthProfileCredential } from "../auth-profiles/types.js";
import { resolveAgentHarnessPolicy } from "../harness/policy.js";
import { modelTransportRoutesMatch } from "../model-compat-catalog.js";
import { normalizeStaticProviderModelId } from "../model-selection-normalize.js";
import { effectiveModelServingContextWindow } from "../model-serving-context.js";
import {
  buildSuppressedBuiltInModelError,
  shouldUnconditionallySuppress,
} from "../model-suppression.js";
import type { ModelRegistry } from "../sessions/model-registry.js";
import {
  applyConfiguredProviderOverrides,
  findInlineModelMatch,
  mergeCatalogInlineModel,
  resolveConfiguredProviderConfig,
  shouldSuppressConfiguredModel,
} from "./model.configured-overrides.js";
import type { InlineModelEntry } from "./model.inline-provider.js";
import {
  resolveRuntimeHooks,
  normalizeResolvedModel,
  type ProviderRuntimeHooks,
} from "./model.provider-hooks.js";
import {
  resolveManifestModelCatalogProviderAliasMetadata,
  type ManifestModelCatalogProviderAliasMetadata,
} from "./model.static-catalog.js";

type ExplicitModelResolution =
  | { kind: "resolved"; model: Model; source: "configured" }
  | { kind: "resolved"; dropOnRuntimeMiss: boolean; model: Model; source: "registry" }
  | { kind: "suppressed" | "unavailable"; error?: string };

export function normalizeConfiguredProviderModel(
  params: Parameters<typeof applyConfiguredProviderOverrides>[0] & { agentDir?: string },
): Model | undefined {
  // One synchronous resolution owns its handles; custom/static hooks retain their policy.
  const prepared =
    !params.runtimeHooks || params.runtimeHooks === resolveRuntimeHooks()
      ? {
          ...params,
          runtimeHooks: {
            ...resolveRuntimeHooks(),
            ...createProviderModelNormalizationHooks({
              config: params.cfg,
              workspaceDir: params.workspaceDir,
            }),
          },
        }
      : params;
  const model = applyConfiguredProviderOverrides(prepared);
  if (!model) {
    return undefined;
  }
  const resolved = normalizeResolvedModel({ ...prepared, model });
  const servingWindow = effectiveModelServingContextWindow(resolved);
  return servingWindow !== undefined &&
    resolved.maxTokens !== undefined &&
    resolved.maxTokens > servingWindow
    ? { ...resolved, maxTokens: servingWindow }
    : resolved;
}

export function resolveExplicitModelWithRegistry(params: {
  provider: string;
  modelId: string;
  modelRegistry: ModelRegistry;
  cfg?: OpenClawConfig;
  agentDir?: string;
  manifestAlias: ManifestModelCatalogProviderAliasMetadata;
  workspaceDir?: string;
  runtimeHooks?: ProviderRuntimeHooks;
  preparedInlineProviderModels?: readonly InlineModelEntry[];
  preparedCatalogModel?: ProviderRuntimeModel;
  getStaticCatalogModel?: () => ProviderRuntimeModel | undefined;
}): ExplicitModelResolution | undefined {
  const { provider, modelId, modelRegistry, cfg, workspaceDir } = params;
  // Competing activated owners cannot lend either model or transport authority.
  if (params.manifestAlias.ambiguous) {
    return { kind: "unavailable" };
  }
  if (shouldUnconditionallySuppress({ provider, id: modelId, config: cfg, workspaceDir })) {
    return { kind: "suppressed" };
  }
  const providerMetadataOwners = modelRegistry.getProviderMetadataOwners();
  const providerConfig = resolveConfiguredProviderConfig(cfg, provider);
  const suppressionError = (baseUrl: string | undefined) =>
    buildSuppressedBuiltInModelError({ provider, id: modelId, config: cfg, baseUrl, workspaceDir });
  const inlineMatch = findInlineModelMatch({
    providers: cfg?.models?.providers ?? {},
    preparedModels: params.preparedInlineProviderModels,
    useListing: cfg?.models?.mode !== "replace",
    provider,
    modelId,
  });
  const inlineModel = inlineMatch?.api ? inlineMatch : undefined;
  const registryModel = params.preparedCatalogModel ?? modelRegistry.find(provider, modelId);
  const staticCatalogModel = inlineModel ? params.getStaticCatalogModel?.() : undefined;
  // Live facts belong to their route; authored fields still override the catalog donor.
  const catalogModel =
    inlineModel && registryModel && modelTransportRoutesMatch(registryModel, inlineModel)
      ? registryModel
      : staticCatalogModel;
  const discoveredModel = inlineModel
    ? {
        ...mergeCatalogInlineModel(catalogModel, inlineModel as Model),
        cost: registryModel?.cost ?? staticCatalogModel?.cost ?? inlineModel.cost,
      }
    : registryModel;
  if (!discoveredModel) {
    // An authored row without transport cannot borrow provider fallback authority.
    if (inlineMatch) {
      return undefined;
    }
    const error = suppressionError(providerConfig?.baseUrl);
    return error ? { kind: "suppressed", error } : undefined;
  }
  const model = normalizeConfiguredProviderModel({
    ...params,
    discoveredModel,
    providerConfig,
    providerMetadataOwners,
    preferDiscoveredTransport: Boolean(inlineModel),
    staticCatalogModel: catalogModel,
  });
  if (!model) {
    return undefined;
  }
  // Suppression follows the normalized model-level route, including custom endpoint overrides.
  if (
    !inlineModel ||
    shouldSuppressConfiguredModel({ provider, modelId, cfg, workspaceDir, baseUrl: model.baseUrl })
  ) {
    const error = suppressionError(model.baseUrl);
    if (error) {
      return { kind: "suppressed", error };
    }
  }
  return inlineModel
    ? { kind: "resolved", source: "configured", model }
    : {
        kind: "resolved",
        source: "registry",
        model,
        dropOnRuntimeMiss:
          normalizeProviderId(provider) === "openai" &&
          modelId.trim().toLowerCase() === "gpt-5.3-codex-spark" &&
          !(providerConfig?.baseUrl ?? discoveredModel.baseUrl),
      };
}

type DynamicModelAuthProfile = {
  authProfileId?: string;
  authProfileMode?: AuthProfileCredential["type"] | "aws-sdk";
};

export async function resolveDynamicModelAuthProfile(params: {
  abortSignal?: AbortSignal;
  provider: string;
  modelId: string;
  cfg?: OpenClawConfig;
  agentDir?: string;
  authProfileId?: string;
  authProfileMode?: AuthProfileCredential["type"] | "aws-sdk";
  preferredProfile?: string;
}): Promise<DynamicModelAuthProfile> {
  params.abortSignal?.throwIfAborted();
  const explicitProfileId = params.authProfileId?.trim() || undefined;
  // A prepared mode is authoritative; model discovery does not reselect its credentials.
  if (params.authProfileMode) {
    return {
      ...(explicitProfileId ? { authProfileId: explicitProfileId } : {}),
      authProfileMode: params.authProfileMode,
    };
  }
  const agentDir = params.agentDir;
  const readOptions = {
    readOnly: true,
    migrationProvider: params.provider,
    allowKeychainPrompt: false,
    profileId: explicitProfileId,
    config: params.cfg,
    externalCli: externalCliDiscoveryForProviderAuth({
      cfg: params.cfg,
      provider: params.provider,
      profileId: explicitProfileId,
      preferredProfile: params.preferredProfile,
    }),
  };
  const store = await loadAuthProfileStoreForRuntimeAsync(agentDir, readOptions);
  params.abortSignal?.throwIfAborted();
  const profileId =
    explicitProfileId ??
    resolveAuthProfileOrder({
      cfg: params.cfg,
      store,
      provider: params.provider,
      preferredProfile: params.preferredProfile,
      forModel: params.modelId,
      includePendingOAuthRefresh: true,
    })[0];
  if (!profileId) {
    return {};
  }
  const credential = store.profiles[profileId];
  const configuredMode = params.cfg?.auth?.profiles?.[profileId]?.mode;
  if (explicitProfileId && !credential && configuredMode !== "aws-sdk") {
    // Credential-scoped discovery cannot distinguish a missing model after its profile is removed.
    throw createSelectedAuthProfileUnavailableError({
      provider: params.provider,
      modelId: params.modelId,
      profileId,
    });
  }
  return {
    authProfileId: profileId,
    ...(credential?.type || configuredMode
      ? { authProfileMode: credential?.type ?? configuredMode }
      : {}),
  };
}

async function resolvePluginDynamicModelWithRegistry(
  params: ResolveModelWithPreparedRegistryParams,
): Promise<Model | undefined> {
  const { provider, modelId, modelRegistry, cfg, agentDir, workspaceDir } = params;
  const runtimeHooks = params.runtimeHooks ?? resolveRuntimeHooks();
  const providerConfig = resolveConfiguredProviderConfig(cfg, provider);
  let pluginDynamicModel = params.preparedDynamicModel;
  if (!pluginDynamicModel) {
    const authProfile =
      params.preparedAuthProfile ?? (await resolveDynamicModelAuthProfile(params));
    params.assertCurrent?.();
    // Prepared models already consumed discovery inputs; only a sync hook needs them again.
    const agentHarnessPolicy = resolveAgentHarnessPolicy({ provider, modelId, config: cfg });
    const inferredAgentRuntimeId =
      agentHarnessPolicy.runtimeSource !== "implicit" ||
      cfg?.plugins?.entries?.codex?.enabled === true
        ? agentHarnessPolicy.runtime
        : undefined;
    const agentRuntimeId = params.agentRuntimeId ?? inferredAgentRuntimeId;
    pluginDynamicModel = runtimeHooks.runProviderDynamicModel({
      provider,
      config: cfg,
      workspaceDir,
      context: {
        config: cfg,
        agentDir,
        workspaceDir,
        ...(agentRuntimeId ? { agentRuntimeId } : {}),
        provider,
        modelId,
        modelRegistry,
        providerConfig,
        ...authProfile,
      },
    }) as ProviderRuntimeModel | undefined;
  }
  if (!pluginDynamicModel) {
    return undefined;
  }
  return normalizeConfiguredProviderModel({
    ...params,
    discoveredModel: pluginDynamicModel,
    providerConfig,
    providerMetadataOwners: modelRegistry.getProviderMetadataOwners(),
    runtimeHooks,
    preferDiscoveredModelMetadata: shouldCompareProviderRuntimeResolvedModel({
      ...params,
      runtimeHooks,
    }),
  });
}

export async function resolveRuntimePreferredSuppressedModel(
  params: ResolveModelWithPreparedRegistryParams,
): Promise<Model | undefined> {
  params.assertCurrent?.();
  const runtimeHooks = params.runtimeHooks ?? resolveRuntimeHooks();
  if (!shouldCompareProviderRuntimeResolvedModel({ ...params, runtimeHooks })) {
    return undefined;
  }
  return resolvePluginDynamicModelWithRegistry({ ...params, runtimeHooks });
}

/**
 * A row whose effort metadata came from the provider's live catalog can go stale
 * in-process while the provider's capability cache refreshes. Resolve it through
 * the provider's own dynamic-model hook so the executable row matches the effort
 * choices the session offers (#160758).
 */
export function isCatalogDerivedRuntimeRow(
  model: { catalogReasoningEfforts?: boolean } | undefined,
): boolean {
  return model?.catalogReasoningEfforts === true;
}

export function shouldCompareProviderRuntimeResolvedModel(params: {
  provider: string;
  modelId: string;
  cfg?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  runtimeHooks: ProviderRuntimeHooks;
}): boolean {
  return (
    params.runtimeHooks.shouldPreferProviderRuntimeResolvedModel?.({
      provider: params.provider,
      config: params.cfg,
      workspaceDir: params.workspaceDir,
      context: {
        provider: params.provider,
        modelId: params.modelId,
        config: params.cfg,
        agentDir: params.agentDir,
        workspaceDir: params.workspaceDir,
      },
    }) ?? false
  );
}

export function normalizeProviderModelRef(params: {
  provider: string;
  modelId: string;
  modelIdSource?: "input" | "selected";
  cfg?: OpenClawConfig;
  workspaceDir?: string;
}): {
  provider: string;
  model: string;
  manifestAlias: ManifestModelCatalogProviderAliasMetadata;
} {
  const manifestAlias = resolveManifestModelCatalogProviderAliasMetadata({
    provider: params.provider,
    modelId: params.modelId,
    cfg: params.cfg,
    workspaceDir: params.workspaceDir,
  });
  return {
    provider: manifestAlias.provider,
    model:
      params.modelIdSource === "selected"
        ? params.modelId
        : normalizeStaticProviderModelId(
            normalizeProviderId(manifestAlias.provider),
            params.modelId,
          ),
    manifestAlias,
  };
}

type ResolveModelWithPreparedRegistryParams = {
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  provider: string;
  modelId: string;
  modelRegistry: ModelRegistry;
  cfg?: OpenClawConfig;
  agentDir?: string;
  agentRuntimeId?: string;
  workspaceDir?: string;
  authProfileId?: string;
  authProfileMode?: AuthProfileCredential["type"] | "aws-sdk";
  preferredProfile?: string;
  runtimeHooks?: ProviderRuntimeHooks;
  skipConfiguredFallback?: boolean;
  manifestAlias: ManifestModelCatalogProviderAliasMetadata;
  // An empty result is prepared too; a dynamic-model miss must not read auth again.
  preparedAuthProfile?: DynamicModelAuthProfile;
  preparedDynamicModel?: ProviderRuntimeModel;
  getStaticCatalogModel?: () => ProviderRuntimeModel | undefined;
};

export async function resolveModelWithPreparedRegistry(
  params: ResolveModelWithPreparedRegistryParams,
): Promise<Model | undefined> {
  params.assertCurrent?.();
  const runtimeHooks = params.runtimeHooks ?? resolveRuntimeHooks();
  const explicitModel = resolveExplicitModelWithRegistry(params);
  if (explicitModel?.kind === "unavailable") {
    return undefined;
  }
  if (explicitModel?.kind === "suppressed") {
    return resolveRuntimePreferredSuppressedModel(params);
  }
  if (
    explicitModel?.kind === "resolved" &&
    !shouldCompareProviderRuntimeResolvedModel({ ...params, runtimeHooks }) &&
    !isCatalogDerivedRuntimeRow(explicitModel.model)
  ) {
    return explicitModel.model;
  }
  const pluginDynamicModel = await resolvePluginDynamicModelWithRegistry(params);
  params.assertCurrent?.();
  if (explicitModel?.kind === "resolved") {
    return (
      pluginDynamicModel ??
      (explicitModel.source === "registry" && explicitModel.dropOnRuntimeMiss
        ? undefined
        : explicitModel.model)
    );
  }
  if (pluginDynamicModel) {
    return pluginDynamicModel;
  }
  return params.skipConfiguredFallback
    ? undefined
    : normalizeConfiguredProviderModel({
        ...params,
        providerMetadataOwners: params.modelRegistry.getProviderMetadataOwners(),
      });
}
