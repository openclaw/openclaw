import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { Model } from "../../llm/types.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { providerOwnsDynamicModelPreparation } from "../../plugins/provider-runtime.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { resolveModelCostConfig } from "../../utils/usage-format.js";
import { resolveDefaultAgentDir } from "../agent-scope.js";
import type { AuthProfileCredential } from "../auth-profiles/types.js";
import { assertModelSupportsChat } from "../failover/error.js";
import { resolveLegacyInheritedAuthDir } from "../legacy-inherited-auth-dir.js";
import type { ModelCatalogEntry } from "../model-catalog.types.js";
import { modelTransportRoutesMatch } from "../model-compat-catalog.js";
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
  /** Selected executable IDs must not pass through input aliases again. */
  modelIdSource?: "input" | "selected";
  allowBundledStaticCatalogFallback?: boolean;
  /** Only harness-owned execution may replace configured transport with catalog defaults. */
  preferBundledStaticCatalogTransport?: boolean;
  agentRuntimeId?: string;
  skipAgentDiscovery?: boolean;
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
  /** Core simple completions need one row; SDK resolvers and agent sessions need full stores. */
  selectedModelStores?: boolean;
  /** Resolve local provider facts without starting asynchronous catalog discovery. */
  deferProviderDynamicModelPreparation?: boolean;
};

/**
 * The transport bills each call from `model.cost`, so it carries the pricing owner's answer:
 * authored prices, then the hosted catalog over the bundled row it supersedes. The runtime row's
 * own cost is a bundled snapshot or a discovery zero placeholder (a newly released Claude model,
 * for example) and stays only when the owner has no price, as for private endpoints.
 * Configured overrides already priced the rows of a provider whose models.json or source config
 * authors model costs, with their own alias, tier and inherited-field rules; those rows keep their
 * price. Accepted edge: one authored row keeps that provider's other priced rows on their bundled
 * snapshot, as before.
 */
async function withResolvedPricing(
  model: Model,
  cfg: OpenClawConfig | undefined,
  agentDir: string,
) {
  const cost = await resolveModelCostConfig({
    provider: model.provider,
    model: model.id,
    config: cfg,
    agentDir,
    runtimeCost: model.cost,
  });
  // The owner answers all-zero only for authored or publisher-validated free pricing.
  return cost && cost !== model.cost ? { ...model, cost } : model;
}

/** Creates isolated model/auth stores for harnesses that own model discovery themselves. */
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
      /** Local preparation exhausted its facts without invoking the provider's async model owner. */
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
      // Standalone runs publish an exact workspace owner. Gateway owners may instead carry an
      // authoritative launch workspace, which the workspace-free lookup above resolves by agent.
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
  // Route-projected cfg owns transport/auth; the snapshot contributes generation facts only.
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
    // An admitted grant replaces static support only for its own physical route.
    const catalog =
      preparedModelRuntime && readCapturedPreparedModelRuntimeCatalog(preparedModelRuntime);
    const captured = catalog?.entries.find(
      (entry) => matchesSelectedModel(entry) && modelTransportRoutesMatch(entry, declared ?? {}),
    );
    // Typed-only veto (#184996). Accepted edge: a main/nightly catalog saved under #198288 can refuse a
    // listed model until the first restart after upgrading; releases never saved that value.
    assertModelSupportsChat(captured?.inference?.chat ?? declared?.inference?.chat, normalizedRef);
    const finishModel = async (resolved: Model) => {
      // Live augmentation can fill a size after the registry was forked. Only
      // trust the admitted count for the same physical route, never a peer API
      // or native runtime sharing the model name.
      let selected = resolved;
      if (
        catalog &&
        selected.parameterCount === undefined &&
        selected.api &&
        selected.baseUrl?.trim() &&
        matchesSelectedModel(selected)
      ) {
        const matchesRoute = (entry: ModelCatalogEntry) =>
          entry.parameterCount !== undefined &&
          !entry.nativeRuntime &&
          matchesSelectedModel(entry) &&
          modelTransportRoutesMatch(entry, selected);
        const donor =
          captured && matchesRoute(captured) ? captured : catalog.routeVariants.find(matchesRoute);
        const parameterCount = asPositiveSafeInteger(donor?.parameterCount);
        if (parameterCount !== undefined) {
          selected = { ...selected, parameterCount };
        }
      }
      const model = await withResolvedPricing(selected, cfg, resolvedAgentDir);
      options?.assertCurrent?.();
      return { model, logicalRef, authStorage, modelRegistry };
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
      // Inline rows carry configured transport and headers; only their captured config can reuse them.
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
    let refreshed: ProviderRuntimeModel | undefined;
    const resolveDynamicAttempt = async () => {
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
      refreshed = preparedDynamicModel ?? undefined;
      return resolveModelWithPreparedRegistry({
        ...registryParams,
        preparedAuthProfile: authProfile,
        ...(preparedDynamicModel ? { preparedDynamicModel } : {}),
        ...(options?.allowBundledStaticCatalogFallback ? { skipConfiguredFallback: true } : {}),
      });
    };
    const providerRuntimeMetadataShouldWin =
      shouldCompareProviderRuntimeResolvedModel(registryParams);
    let model =
      explicitModel?.kind === "resolved" && !providerRuntimeMetadataShouldWin
        ? explicitModel.model
        : undefined;
    model ??= await resolveDynamicAttempt();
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
    // A live row on this physical route supersedes admitted size evidence even
    // when the server has withdrawn the count. A preparation miss does not.
    if (
      model &&
      refreshed &&
      model.parameterCount === undefined &&
      matchesSelectedModel(model) &&
      matchesSelectedModel(refreshed) &&
      model.api &&
      model.baseUrl?.trim() &&
      modelTransportRoutesMatch(refreshed, model)
    ) {
      const pricedModel = await withResolvedPricing(model, cfg, resolvedAgentDir);
      options?.assertCurrent?.();
      return { model: pricedModel, logicalRef, authStorage, modelRegistry };
    }
    if (model) {
      return finishModel(model);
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

// Providers registered by setup/auth can explain an otherwise opaque model miss.
// See https://github.com/openclaw/openclaw/issues/17328.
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
  // The provider knows why its own model is missing; registration advice is the generic fallback.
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
  // Legacy openai-codex refs can come from model selections, provider config,
  // or persisted routes. All of them should be repaired by doctor rather than
  // turned into a new models.providers[] registration.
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
  // Runtime-bound models use the harness/account catalog; registering a retired
  // model in models.providers would hide the miss until the provider rejects it.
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
