import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { Model } from "../../llm/types.js";
import { resolveModelCostConfig } from "../../model-catalog/usage-pricing.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { providerOwnsDynamicModelPreparation } from "../../plugins/provider-runtime.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { resolveDefaultAgentDir } from "../agent-scope.js";
import type { AuthProfileCredential } from "../auth-profiles/types.js";
import {
  createNativeModelOwnedRuntimeModel,
  findNativeOwnedCatalogEntry,
  resolveDefaultModelMaxTokens,
} from "../defaults.js";
import { assertModelSupportsChat } from "../failover/error.js";
import { resolveLegacyInheritedAuthDir } from "../legacy-inherited-auth-dir.js";
import type { ModelCatalogEntry } from "../model-catalog.types.js";
import {
  modelTransportRoutesMatch,
  modelTransportRoutesPhysicallyMatch,
} from "../model-compat-catalog.js";
import { resolveModelWorkspaceDir } from "../model-discovery-context.js";
import { modelKey, type ModelRef } from "../model-ref-shared.js";
import { findNormalizedProviderValue, normalizeProviderId } from "../model-selection.js";
import { buildSuppressedBuiltInModelError } from "../model-suppression.js";
import { readCapturedPreparedModelRuntimeCatalog } from "../prepared-model-runtime.capture.js";
import {
  getPreparedModelRuntimeSnapshot,
  loadPreparedModelRuntimeSnapshot,
  type PreparedModelRuntimeSnapshot,
} from "../prepared-model-runtime.js";
import { AuthStorage } from "../sessions/auth-storage.core.js";
import { ModelRegistry } from "../sessions/model-registry.core.js";
import { mergeModelMediaInput } from "./model.compat.js";
import { resolveConfiguredProviderConfig } from "./model.configured-overrides.js";
import { type ProviderRuntimeHooks, resolveRuntimeHooks } from "./model.provider-hooks.js";
import {
  normalizeConfiguredProviderModel,
  normalizeProviderModelRef,
  resolveDynamicModelAuthProfile,
  resolveExplicitModelWithRegistry,
  resolveModelWithPreparedRegistry,
  resolveRuntimePreferredSuppressedModel,
  isCatalogDerivedRuntimeRow,
  shouldCompareProviderRuntimeResolvedModel,
} from "./model.registry-resolution.js";
import {
  resolveBundledProviderStaticCatalogModel,
  resolveBundledStaticCatalogModel,
} from "./model.static-catalog.js";

type AsyncModelResolutionOptions = {
  assertCurrent?: () => void;
  authStorage?: AuthStorage;
  modelRegistry?: ModelRegistry;
  agentId?: string;
  runtimeHooks?: ProviderRuntimeHooks;
  skipProviderRuntimeHooks?: boolean;
  workspaceDir?: string;
  authProfileId?: string;
  authProfileMode?: AuthProfileCredential["type"] | "aws-sdk";
  preferredProfile?: string;
  abortSignal?: AbortSignal;
  modelIdSource?: "input" | "selected";
  allowBundledStaticCatalogFallback?: boolean;
  preferBundledStaticCatalogTransport?: boolean;
  agentRuntimeId?: string;
  skipAgentDiscovery?: boolean;
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
  selectedModelStores?: boolean;
  deferProviderDynamicModelPreparation?: boolean;
};

export function resolveNativeOwnedRuntimeModel(
  params: Parameters<typeof findNativeOwnedCatalogEntry>[0],
): ProviderRuntimeModel | undefined {
  const { provider, modelId } = params;
  const entry = findNativeOwnedCatalogEntry(params);
  if (!entry) {
    return undefined;
  }
  // A native-owned row bypasses embedded resolution. Reject a declared
  // non-chat route here, before a miss could trigger host materialization.
  assertModelSupportsChat(entry.inference?.chat, { provider, model: modelId });
  const model = createNativeModelOwnedRuntimeModel({ provider, modelId });
  return {
    ...model,
    name: entry.name,
    reasoning: entry.reasoning ?? model.reasoning,
    input: entry.input?.filter((kind) => kind === "text" || kind === "image") ?? model.input,
    contextWindow: entry.contextWindow ?? model.contextWindow,
    maxTokens: entry.contextWindow
      ? resolveDefaultModelMaxTokens(entry.contextWindow)
      : model.maxTokens,
    ...(entry.contextTokens !== undefined ? { contextTokens: entry.contextTokens } : {}),
    ...(entry.contextWindows ? { contextWindows: entry.contextWindows } : {}),
    ...(entry.contextWindowDefault ? { contextWindowDefault: entry.contextWindowDefault } : {}),
    ...(entry.compat ? { compat: entry.compat } : {}),
    ...(entry.mediaInput ? { mediaInput: entry.mediaInput } : {}),
  };
}

export function createEmptyAgentDiscoveryStores(): {
  authStorage: AuthStorage;
  modelRegistry: ModelRegistry;
} {
  const authStorage = AuthStorage.inMemory({});
  return { authStorage, modelRegistry: ModelRegistry.inMemory(authStorage) };
}

type ModelResolution = {
  authStorage: AuthStorage;
  modelRegistry: ModelRegistry;
} & (
  | { model: Model; logicalRef: Readonly<ModelRef>; error?: undefined }
  | {
      model?: undefined;
      error: string;
      deferred?: "provider-dynamic-model";
    }
);

export async function resolveModelAsync(
  provider: string,
  modelId: string,
  agentDir?: string,
  cfg?: OpenClawConfig,
  options?: AsyncModelResolutionOptions,
): Promise<ModelResolution> {
  options?.assertCurrent?.();
  const resolvedAgentDir = agentDir ?? resolveDefaultAgentDir(cfg ?? {});
  const derivedWorkspaceDir = resolveModelWorkspaceDir(
    cfg,
    options?.workspaceDir,
    options?.agentId,
  );
  let preparedModelRuntime = options?.preparedModelRuntime;
  if (
    !preparedModelRuntime &&
    !options?.skipAgentDiscovery &&
    (!options?.authStorage || !options?.modelRegistry)
  ) {
    const snapshotParams = {
      ...(options?.agentId ? { agentId: options.agentId } : {}),
      agentDir: resolvedAgentDir,
      config: cfg ?? {},
      inheritedAuthDir: resolveLegacyInheritedAuthDir(cfg ?? {}),
    };
    preparedModelRuntime = getPreparedModelRuntimeSnapshot({
      ...snapshotParams,
      ...(options?.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
    });
    if (!preparedModelRuntime && !options?.workspaceDir && derivedWorkspaceDir) {
      preparedModelRuntime = getPreparedModelRuntimeSnapshot({
        ...snapshotParams,
        workspaceDir: derivedWorkspaceDir,
      });
    }
    preparedModelRuntime ??= await loadPreparedModelRuntimeSnapshot({
      ...snapshotParams,
      ...(derivedWorkspaceDir ? { workspaceDir: derivedWorkspaceDir } : {}),
    });
  }
  const resolve = async () => {
    options?.assertCurrent?.();
    const workspaceDir =
      options?.workspaceDir ?? preparedModelRuntime?.workspaceDir ?? derivedWorkspaceDir;
    const normalizedRef = normalizeProviderModelRef({
      provider,
      modelId,
      cfg,
      workspaceDir,
      modelIdSource: options?.modelIdSource,
    });
    const logicalRef = { provider: normalizedRef.provider, model: normalizedRef.model };
    let { authStorage, modelRegistry } = options ?? {};
    if (!authStorage || !modelRegistry) {
      const stores =
        preparedModelRuntime?.createStores(
          undefined,
          options?.selectedModelStores
            ? { provider: normalizedRef.provider, modelId: normalizedRef.model }
            : undefined,
        ) ?? createEmptyAgentDiscoveryStores();
      authStorage ??= stores.authStorage;
      modelRegistry ??= options?.authStorage
        ? stores.modelRegistry.fork(authStorage)
        : stores.modelRegistry;
    }
    const matchesSelectedModel = (entry: { provider: string; id: string }) =>
      entry.provider === normalizedRef.provider && entry.id === normalizedRef.model;
    const declared = preparedModelRuntime?.modelCatalog.entries.find(matchesSelectedModel);
    const catalog =
      preparedModelRuntime && readCapturedPreparedModelRuntimeCatalog(preparedModelRuntime);
    const captured = catalog?.entries.find(
      (entry) => matchesSelectedModel(entry) && modelTransportRoutesMatch(entry, declared ?? {}),
    );
    assertModelSupportsChat(captured?.inference?.chat ?? declared?.inference?.chat, normalizedRef);
    const finishModel = async (resolved: Model, refreshed?: ProviderRuntimeModel) => {
      // A fresh row for this route supersedes the admitted size even when the
      // server stopped reporting a count. A preparation miss is not a refresh.
      let selected = resolved;
      if (
        catalog &&
        selected.parameterCount === undefined &&
        selected.api &&
        selected.baseUrl?.trim() &&
        matchesSelectedModel(selected) &&
        !(
          refreshed &&
          matchesSelectedModel(refreshed) &&
          modelTransportRoutesPhysicallyMatch(refreshed, selected)
        )
      ) {
        const matchesRoute = (entry: ModelCatalogEntry) =>
          entry.parameterCount !== undefined &&
          !entry.nativeRuntime &&
          matchesSelectedModel(entry) &&
          modelTransportRoutesPhysicallyMatch(entry, selected);
        const donor =
          captured && matchesRoute(captured) ? captured : catalog.routeVariants.find(matchesRoute);
        const parameterCount = asPositiveSafeInteger(donor?.parameterCount);
        if (parameterCount !== undefined) {
          selected = { ...selected, parameterCount };
        }
      }
      const cost = await resolveModelCostConfig({
        provider: selected.provider,
        model: selected.id,
        config: cfg,
        agentDir: resolvedAgentDir,
        runtimeCost: selected.cost,
      });
      options?.assertCurrent?.();
      return {
        model: cost && cost !== selected.cost ? { ...selected, cost } : selected,
        logicalRef,
        authStorage,
        modelRegistry,
      };
    };
    const runtimeHooks = resolveRuntimeHooks(options);
    let staticCatalogResolved = false;
    let staticCatalogModel: ProviderRuntimeModel | undefined;
    const getManifestStaticCatalogModel = () => {
      if (!staticCatalogResolved) {
        staticCatalogResolved = true;
        staticCatalogModel =
          preparedModelRuntime?.findConfiguredRuntimeModel(
            normalizedRef.provider,
            normalizedRef.model,
          ) ??
          resolveBundledStaticCatalogModel({
            provider: normalizedRef.provider,
            modelId: normalizedRef.model,
            cfg,
            workspaceDir,
            includeRuntimeDiscovery: true,
            ...(preparedModelRuntime
              ? { metadataSnapshot: preparedModelRuntime.metadataSnapshot }
              : {}),
          });
      }
      return staticCatalogModel;
    };
    const registryParams = {
      abortSignal: options?.abortSignal,
      assertCurrent: options?.assertCurrent,
      provider: normalizedRef.provider,
      modelId: normalizedRef.model,
      modelRegistry,
      cfg,
      agentDir: resolvedAgentDir,
      ...(options?.agentRuntimeId ? { agentRuntimeId: options.agentRuntimeId } : {}),
      manifestAlias: normalizedRef.manifestAlias,
      workspaceDir,
      authProfileId: options?.authProfileId,
      authProfileMode: options?.authProfileMode,
      preferredProfile: options?.preferredProfile,
      runtimeHooks,
      getStaticCatalogModel: getManifestStaticCatalogModel,
    };
    const explicitModel = resolveExplicitModelWithRegistry({
      ...registryParams,
      preparedInlineProviderModels:
        cfg === preparedModelRuntime?.config
          ? preparedModelRuntime?.inlineProviderModels
          : undefined,
    });
    if (explicitModel && explicitModel.kind !== "resolved") {
      const suppressedRuntimeModel =
        explicitModel.kind === "suppressed"
          ? await resolveRuntimePreferredSuppressedModel(registryParams)
          : undefined;
      options?.assertCurrent?.();
      if (suppressedRuntimeModel) {
        return finishModel(suppressedRuntimeModel);
      }
      return {
        error: explicitModel.error ?? buildUnknownModelError(registryParams),
        authStorage,
        modelRegistry,
      };
    }
    const providerConfig = resolveConfiguredProviderConfig(cfg, normalizedRef.provider);
    const preparedMetadataSnapshot = preparedModelRuntime?.metadataSnapshot;
    let providerStaticCatalogLookup: Promise<ProviderRuntimeModel | undefined> | undefined;
    const resolveStaticCatalogModel = async () => {
      if (!options?.allowBundledStaticCatalogFallback) {
        return undefined;
      }
      return (
        getManifestStaticCatalogModel() ??
        (await (providerStaticCatalogLookup ??= resolveBundledProviderStaticCatalogModel({
          provider: normalizedRef.provider,
          modelId: normalizedRef.model,
          cfg,
          workspaceDir,
          ...(preparedMetadataSnapshot ? { metadataSnapshot: preparedMetadataSnapshot } : {}),
        })))
      );
    };
    const resolveStaticCatalogFallbackModel = async () => {
      const catalogModel = await resolveStaticCatalogModel();
      options?.assertCurrent?.();
      if (!catalogModel) {
        return undefined;
      }
      return normalizeConfiguredProviderModel({
        ...registryParams,
        discoveredModel: catalogModel,
        providerConfig,
        providerMetadataOwners: preparedMetadataSnapshot?.owners,
        preferDiscoveredModelMetadata: true,
        preferDiscoveredTransport: options?.preferBundledStaticCatalogTransport,
        staticCatalogModel: catalogModel,
      });
    };
    const providerRuntimeMetadataShouldWin =
      shouldCompareProviderRuntimeResolvedModel(registryParams) ||
      (explicitModel?.kind === "resolved" && isCatalogDerivedRuntimeRow(explicitModel.model));
    let model =
      explicitModel?.kind === "resolved" && !providerRuntimeMetadataShouldWin
        ? explicitModel.model
        : undefined;
    let refreshed: ProviderRuntimeModel | undefined;
    if (!model) {
      const authProfile = await resolveDynamicModelAuthProfile(registryParams);
      options?.assertCurrent?.();
      const preparedDynamicModel = options?.deferProviderDynamicModelPreparation
        ? undefined
        : await runtimeHooks.prepareProviderDynamicModel({
            provider: normalizedRef.provider,
            config: cfg,
            workspaceDir,
            context: {
              config: cfg,
              agentDir: resolvedAgentDir,
              ...(options?.agentRuntimeId ? { agentRuntimeId: options.agentRuntimeId } : {}),
              workspaceDir,
              provider: normalizedRef.provider,
              modelId: normalizedRef.model,
              modelRegistry,
              providerConfig,
              ...authProfile,
            },
          });
      options?.assertCurrent?.();
      if (preparedDynamicModel) {
        refreshed = preparedDynamicModel;
      }
      model = await resolveModelWithPreparedRegistry({
        ...registryParams,
        preparedAuthProfile: authProfile,
        ...(preparedDynamicModel ? { preparedDynamicModel } : {}),
        ...(options?.allowBundledStaticCatalogFallback ? { skipConfiguredFallback: true } : {}),
      });
    }
    options?.assertCurrent?.();
    if (!model && !explicitModel && options?.allowBundledStaticCatalogFallback) {
      model = await resolveStaticCatalogFallbackModel();
      options?.assertCurrent?.();
      model ??= normalizeConfiguredProviderModel({
        ...registryParams,
        providerMetadataOwners: preparedMetadataSnapshot?.owners,
      });
    }
    if (model && options?.allowBundledStaticCatalogFallback) {
      const staticMediaInput = (await resolveStaticCatalogModel())?.mediaInput;
      options?.assertCurrent?.();
      const resolvedMediaInput = (model as ProviderRuntimeModel).mediaInput;
      const mediaInput = mergeModelMediaInput(staticMediaInput, resolvedMediaInput);
      if (mediaInput) {
        model = { ...(model as ProviderRuntimeModel), mediaInput } as typeof model;
      }
    }
    if (model) {
      return finishModel(model, refreshed);
    }
    return {
      error: buildUnknownModelError(registryParams),
      ...(options?.deferProviderDynamicModelPreparation &&
      providerOwnsDynamicModelPreparation({
        provider: normalizedRef.provider,
        config: cfg,
        workspaceDir,
      })
        ? { deferred: "provider-dynamic-model" as const }
        : {}),
      authStorage,
      modelRegistry,
    };
  };
  return preparedModelRuntime
    ? await withPluginRuntimeGenerationScope(preparedModelRuntime, resolve)
    : await resolve();
}

function buildUnknownModelError(params: {
  provider: string;
  modelId: string;
  cfg?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  runtimeHooks?: ProviderRuntimeHooks;
}): string {
  const suppressed = buildSuppressedBuiltInModelError({
    provider: params.provider,
    id: params.modelId,
    ...(params.cfg ? { config: params.cfg } : {}),
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
  });
  if (suppressed) {
    return suppressed;
  }
  const base = `Unknown model: ${params.provider}/${params.modelId}`;
  const runtimeHooks = params.runtimeHooks ?? resolveRuntimeHooks();
  const hint =
    runtimeHooks.buildProviderUnknownModelHintWithPlugin({
      provider: params.provider,
      config: params.cfg,
      workspaceDir: params.workspaceDir,
      env: process.env,
      context: {
        config: params.cfg,
        agentDir: params.agentDir,
        workspaceDir: params.workspaceDir,
        env: process.env,
        provider: params.provider,
        modelId: params.modelId,
      },
    }) ?? buildMissingProviderModelRegistrationHint(params);
  return hint
    ? `${base}. ${hint}`
    : `${base}. Run \`openclaw models list --refresh --provider ${params.provider}\` to inspect this provider's model choices, then retry with a model supported by your account.`;
}

function buildMissingProviderModelRegistrationHint(params: {
  provider: string;
  modelId: string;
  cfg?: OpenClawConfig;
}): string | undefined {
  if (normalizeProviderId(params.provider) === "openai-codex") {
    return `"openai-codex" is a legacy provider ID. Run \`openclaw doctor --fix\` to migrate legacy model and provider config to the current OpenAI format. If the provider has no authenticated profile, run \`openclaw models status\` to check provider auth and re-authenticate if needed. See https://docs.openclaw.ai/concepts/model-providers.`;
  }
  const configuredModels = params.cfg?.agents?.defaults?.models;
  if (!configuredModels) {
    return undefined;
  }
  const agentModelKey = modelKey(params.provider, params.modelId);
  const configuredEntry =
    configuredModels[agentModelKey] ?? configuredModels[`${params.provider}/${params.modelId}`];
  if (!configuredEntry) {
    return undefined;
  }
  const agentRuntimeId = configuredEntry.agentRuntime?.id;
  if (agentRuntimeId) {
    return `Found agents.defaults.models["${agentModelKey}"] bound to the "${agentRuntimeId}" agent runtime. Models served by an agent runtime come from that runtime and its linked account, not from models.providers["${params.provider}"].models[] — registering it there will not make it usable. Confirm "${params.modelId}" is still offered by the "${agentRuntimeId}" runtime and switch agents.defaults.model.primary to a currently available model (run \`openclaw models list --refresh --provider ${params.provider}\` to list them). See https://docs.openclaw.ai/concepts/model-providers.`;
  }
  const providerConfig = findNormalizedProviderValue(
    params.cfg?.models?.providers,
    params.provider,
  );
  if (providerConfig?.models?.some((entry) => entry.id === params.modelId)) {
    return undefined;
  }
  return `Found agents.defaults.models["${agentModelKey}"], but no matching models.providers["${params.provider}"].models[] entry. Add { "id": "${params.modelId}", "name": "${params.modelId}" } to models.providers["${params.provider}"].models[] to register this provider model. For custom or proxy providers, also set api and baseUrl so requests route to the intended endpoint. See https://docs.openclaw.ai/concepts/model-providers.`;
}
