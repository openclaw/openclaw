import { createSystemPromptCacheBoundaryStripper } from "@openclaw/ai/internal/shared";
import type { TransportStream } from "@openclaw/ai/transports";
import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { getRegisteredAgentHarness } from "../agents/harness/registry.js";
import {
  prepareModelProfilePrompt,
  resolveModelProfilePrompt,
} from "../agents/model-profile-prompt.js";
import { resolveModelProfileSelection } from "../agents/model-profile-selection.js";
import type { PreparedModelProfile } from "../agents/model-profile.types.js";
import { resolveBuiltInModelProfile } from "../agents/model-profiles/built-in.js";
import {
  applyPluginTextReplacements,
  mergePluginTextTransforms,
} from "../agents/plugin-text-transforms.js";
import { resolveProviderDisplayName } from "../agents/provider-display-name.js";
import type { ProviderSystemPromptContribution } from "../agents/system-prompt-contribution.js";
import type { ModelProviderConfig } from "../config/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { UsageProviderId } from "../infra/provider-usage.types.js";
import { getCurrentPluginMetadataSnapshot } from "./current-plugin-metadata-snapshot.js";
import type { PluginManifestRegistry } from "./manifest-registry.js";
import type { PluginMetadataRegistryView } from "./plugin-metadata-snapshot.types.js";
import {
  resolvePluginOwnedProviderAuthWith,
  resolveProviderAuthScope,
  type ProviderAuthScopeLookup,
} from "./provider-auth-scope.js";
import { hasConfiguredModelProvider } from "./provider-config-owner.js";
import { resolvePluginDiscoveryProvidersRuntime } from "./provider-discovery.runtime.js";
import {
  resolveProviderAuthProfileId,
  resolveProviderFollowupFallbackRoute,
  ensureProviderRuntimePluginHandle,
  resolveLoadedProviderRuntimePlugin,
  resolveProviderHookPlugin,
  resolveProviderPluginsForHooks,
  resolveProviderRuntimePlugin,
  wrapProviderSimpleCompletionStreamFn,
  type ProviderRuntimePluginHandle,
} from "./provider-hook-runtime.js";
import type { ProviderDynamicModelResult } from "./provider-plugin.types.js";
import {
  resolveBundledProviderPolicySurface,
  resolveProviderPolicySurface,
} from "./provider-public-artifacts.js";
import { matchesProviderPluginRef } from "./provider-registry-shared.js";
import type { ProviderRuntimeModel } from "./provider-runtime-model.types.js";
import {
  prepareSyntheticAuthWithProvider,
  readPreparedSyntheticAuthFact,
  resolveSyntheticAuthWithProvider,
  type PreparedSyntheticAuthFact,
  type PreparedSyntheticAuthFacts,
} from "./provider-synthetic-auth.js";
import {
  attachAccountReasoningEfforts,
  stripProviderDynamicModelFacts,
} from "./provider-thinking-attempt.js";
import {
  resolveOwningPluginIdsForProviderRef,
  resolveUsageHookProviderPluginContracts,
} from "./providers.js";
import { getActivePluginRegistryWorkspaceDirFromState } from "./runtime-state.js";
import type {
  ProviderDeferSyntheticProfileAuthContext,
  ProviderResolveSyntheticAuthContext,
  ProviderCreateStreamFnContext,
  ProviderFetchUsageSnapshotContext,
  ProviderNormalizeConfigContext,
  ProviderNormalizeResolvedModelContext,
  ProviderNormalizeTransportContext,
  ProviderPreferRuntimeResolvedModelContext,
  ProviderPlugin,
  ProviderResolveConfigApiKeyContext,
  ProviderResolveTransportTurnStateContext,
  ProviderSystemPromptContributionContext,
  ProviderTransformSystemPromptContext,
  ProviderTransportTurnState,
  PluginTextTransforms,
} from "./types.js";

type ProviderRuntimeLookup = Pick<
  Parameters<typeof resolveProviderRuntimePlugin>[0],
  "provider" | "config" | "workspaceDir" | "env"
>;

type RuntimeHookName = {
  [K in keyof ProviderPlugin]-?: NonNullable<ProviderPlugin[K]> extends (context: never) => unknown
    ? K
    : never;
}[keyof ProviderPlugin];

function runtimeHook<K extends RuntimeHookName>(name: K) {
  type Hook = Extract<ProviderPlugin[K], (context: never) => unknown>;
  return (
    params: ProviderRuntimeLookup & { context: Parameters<Hook>[0] },
  ): ReturnType<Hook> | undefined => {
    const plugin = resolveProviderRuntimePlugin(params);
    // SAFETY: RuntimeHookName selects a callable; the same key determines its argument and result.
    const hook = plugin?.[name] as ((context: Parameters<Hook>[0]) => ReturnType<Hook>) | undefined;
    return hook?.call(plugin, params.context);
  };
}

function normalizedRuntimeHook<K extends RuntimeHookName>(name: K) {
  const invoke = runtimeHook(name);
  return (params: Parameters<typeof invoke>[0]) => invoke(params) ?? undefined;
}

function asyncRuntimeHook<K extends RuntimeHookName>(name: K) {
  const invoke = runtimeHook(name);
  return async (
    params: Parameters<typeof invoke>[0],
  ): Promise<Awaited<ReturnType<typeof invoke>>> => await Promise.resolve(invoke(params));
}

function toolSchemaHook<K extends "normalizeToolSchemas" | "inspectToolSchemas">(name: K) {
  type Hook = NonNullable<ProviderPlugin[K]>;
  return (
    params: ProviderRuntimeLookup & {
      runtimeHandle?: ProviderRuntimePluginHandle;
      allowRuntimePluginLoad?: boolean;
      context: Parameters<Hook>[0];
    },
  ) => {
    const plugin =
      params.allowRuntimePluginLoad === false
        ? (params.runtimeHandle?.plugin ?? resolveLoadedProviderRuntimePlugin(params))
        : ensureProviderRuntimePluginHandle(params).plugin;
    // SAFETY: Hook derives both argument and result from the selected tool-schema method.
    const hook = plugin?.[name] as ((context: Parameters<Hook>[0]) => ReturnType<Hook>) | undefined;
    return hook ? (Reflect.apply(hook, plugin, [params.context]) ?? undefined) : undefined;
  };
}

function resolveProviderHookRefs(
  provider: string,
  providerConfig?: ModelProviderConfig,
  modelApi?: string,
): string[] {
  const refs = [provider];
  const apiRef = normalizeOptionalString(modelApi ?? providerConfig?.api);
  if (apiRef && normalizeProviderId(apiRef) !== normalizeProviderId(provider)) {
    refs.push(apiRef);
  }
  return refs;
}

function matchesAnyProviderPluginRef(provider: ProviderPlugin, providerRefs: readonly string[]) {
  return providerRefs.some((providerRef) => matchesProviderPluginRef(provider, providerRef));
}

export {
  resolveProviderAuthProfileId,
  resolveProviderFollowupFallbackRoute,
  wrapProviderSimpleCompletionStreamFn,
};

const resolveProviderDynamicModel = normalizedRuntimeHook("resolveDynamicModel");

function materializeProviderDynamicModel(
  result: ProviderDynamicModelResult,
  context: Parameters<typeof resolveProviderDynamicModel>[0]["context"],
): ProviderRuntimeModel {
  const model = stripProviderDynamicModelFacts(result);
  return model !== result && (context.authProfileId?.trim() || context.authProfileMode)
    ? attachAccountReasoningEfforts(model, result.accountReasoningEfforts)
    : model;
}

export function runProviderDynamicModel(
  params: Parameters<typeof resolveProviderDynamicModel>[0],
): ProviderRuntimeModel | undefined {
  const result = resolveProviderDynamicModel(params);
  return result && materializeProviderDynamicModel(result, params.context);
}

export function resolveProviderSystemPromptContribution(
  params: ProviderRuntimeLookup & {
    runtimeHandle?: ProviderRuntimePluginHandle;
    modelProfile?: PreparedModelProfile;
    context: ProviderSystemPromptContributionContext;
  },
): ProviderSystemPromptContribution | undefined {
  const plugin = ensureProviderRuntimePluginHandle(params).plugin;
  const profile = Object.hasOwn(params, "modelProfile")
    ? params.modelProfile
    : resolveBuiltInModelProfile(
        {
          providerId: params.context.provider ?? params.provider,
          canonicalModelId: params.context.modelId,
          runtime: "embedded",
          task: "chat",
        },
        resolveModelProfileSelection(
          params.context.config ?? params.config,
          params.context.agentId,
        ),
      );
  // Resolved values are the input contract; callers need no duplicate prompt metadata.
  const prompt = profile ? prepareModelProfilePrompt(profile.resolved) : undefined;
  const baseOverlay = resolveModelProfilePrompt(
    prompt,
    params.context.config ?? params.config,
    params.context.provider ?? params.provider,
  );
  const context = { ...params.context, profilePromptOrigins: prompt?.origins ?? {} };
  const providerOverlay =
    plugin?.resolvePromptOverlay?.({
      ...context,
      baseOverlay,
    }) ?? undefined;
  const contribution = plugin?.resolveSystemPromptContribution?.(context) ?? undefined;
  const sections = [baseOverlay, providerOverlay, contribution].filter(
    (part) => part !== undefined,
  );
  if (sections.length < 2) {
    return sections[0];
  }
  const stablePrefix = mergeUniquePromptSections(...sections.map((part) => part.stablePrefix));
  const dynamicSuffix = mergeUniquePromptSections(...sections.map((part) => part.dynamicSuffix));
  return {
    ...(stablePrefix ? { stablePrefix } : {}),
    ...(dynamicSuffix ? { dynamicSuffix } : {}),
    sectionOverrides: {
      ...baseOverlay?.sectionOverrides,
      ...providerOverlay?.sectionOverrides,
      ...contribution?.sectionOverrides,
    },
  };
}

function mergeUniquePromptSections(...sections: Array<string | undefined>): string | undefined {
  const uniqueSections = uniqueStrings(
    sections.filter((section): section is string => Boolean(section?.trim())),
  );
  return uniqueSections.length > 0 ? uniqueSections.join("\n\n") : undefined;
}

export function transformProviderSystemPrompt(
  params: ProviderRuntimeLookup & {
    runtimeHandle?: ProviderRuntimePluginHandle;
    context: ProviderTransformSystemPromptContext;
  },
): string {
  const plugin = ensureProviderRuntimePluginHandle(params).plugin;
  const textTransforms = mergePluginTextTransforms(plugin?.textTransforms);
  const transformed =
    plugin?.transformSystemPrompt?.(params.context) ?? params.context.systemPrompt;
  return applyPluginTextReplacements(transformed, textTransforms?.input);
}

export function resolveProviderTextTransforms(
  params: ProviderRuntimeLookup & {
    runtimeHandle?: ProviderRuntimePluginHandle;
  },
): PluginTextTransforms | undefined {
  return mergePluginTextTransforms(
    ensureProviderRuntimePluginHandle(params).plugin?.textTransforms,
  );
}

const dynamicModelRefusalOwners = new WeakMap<object, ProviderPlugin>();

export async function prepareProviderDynamicModel(
  params: ProviderRuntimeLookup & {
    context: Parameters<NonNullable<ProviderPlugin["prepareDynamicModel"]>>[0];
  },
): Promise<ProviderRuntimeModel | undefined> {
  const plugin = resolveProviderRuntimePlugin(params);
  try {
    const result = await plugin?.prepareDynamicModel?.(params.context);
    return result ? materializeProviderDynamicModel(result, params.context) : undefined;
  } catch (error) {
    if (plugin && typeof error === "object" && error !== null) {
      dynamicModelRefusalOwners.set(error, plugin);
    }
    throw error;
  }
}

export function readDynamicModelRefusalOwner(error: unknown): ProviderPlugin | undefined {
  return typeof error === "object" && error !== null
    ? dynamicModelRefusalOwners.get(error)
    : undefined;
}

export function providerOwnsDynamicModelPreparation(params: ProviderRuntimeLookup): boolean {
  return resolveProviderRuntimePlugin(params)?.prepareDynamicModel !== undefined;
}

export function providerOwnsCustomTransport(params: ProviderRuntimeLookup): boolean {
  const plugin = resolveProviderRuntimePlugin(params);
  return plugin?.createStreamFn !== undefined && plugin.transportIgnoresBaseUrl === true;
}

export function shouldPreferProviderRuntimeResolvedModel(
  params: ProviderRuntimeLookup & {
    context: ProviderPreferRuntimeResolvedModelContext;
  },
): boolean {
  return (
    resolveProviderRuntimePlugin(params)?.preferRuntimeResolvedModel?.(params.context) ?? false
  );
}

function completeProviderRuntimeContext<
  T extends { config?: OpenClawConfig; workspaceDir?: string },
>(params: ProviderRuntimeLookup & { context: T }): T {
  return {
    ...params.context,
    ...(params.context.config === undefined && params.config !== undefined
      ? { config: params.config }
      : {}),
    ...(params.context.workspaceDir === undefined && params.workspaceDir !== undefined
      ? { workspaceDir: params.workspaceDir }
      : {}),
  };
}

export function normalizeProviderResolvedModelWithPlugin(
  params: ProviderRuntimeLookup & {
    pluginMetadataSnapshot?: PluginMetadataRegistryView;
    runtimeHandle?: ProviderRuntimePluginHandle;
    context: ProviderNormalizeResolvedModelContext;
  },
): ProviderRuntimeModel | undefined {
  const context = completeProviderRuntimeContext(params);
  return (
    ensureProviderRuntimePluginHandle({
      ...params,
      modelId: params.context.modelId,
    }).plugin?.normalizeResolvedModel?.(context) ?? undefined
  );
}

export function applyProviderResolvedTransportWithPlugin(
  params: ProviderRuntimeLookup & {
    runtimeHandle?: ProviderRuntimePluginHandle;
    resolveFallbackPlugins?: () => readonly ProviderPlugin[];
    context: ProviderNormalizeResolvedModelContext;
  },
): ProviderRuntimeModel | undefined {
  const config = params.context.config ?? params.config;
  const workspaceDir = params.context.workspaceDir ?? params.workspaceDir;
  const normalized = normalizeProviderTransportWithPlugin({
    provider: params.provider,
    config,
    workspaceDir,
    env: params.env,
    runtimeHandle: params.runtimeHandle,
    resolveFallbackPlugins: params.resolveFallbackPlugins,
    modelId: params.context.modelId,
    context: {
      ...(config !== undefined ? { config } : {}),
      ...(workspaceDir !== undefined ? { workspaceDir } : {}),
      provider: params.context.provider,
      modelId: params.context.modelId,
      api: params.context.model.api,
      baseUrl: params.context.model.baseUrl,
    },
  });
  if (!normalized) {
    return undefined;
  }

  const nextApi = normalized.api ?? params.context.model.api;
  const nextBaseUrl = normalized.baseUrl ?? params.context.model.baseUrl;
  if (nextApi === params.context.model.api && nextBaseUrl === params.context.model.baseUrl) {
    return undefined;
  }

  return {
    ...params.context.model,
    // SAFETY: The provider owns both transport normalization and the model API discriminator.
    api: nextApi as ProviderRuntimeModel["api"],
    baseUrl: nextBaseUrl,
  };
}

export function normalizeProviderTransportWithPlugin(
  params: ProviderRuntimeLookup & {
    modelId?: string | null;
    runtimeHandle?: ProviderRuntimePluginHandle;
    resolveFallbackPlugins?: () => readonly ProviderPlugin[];
    context: ProviderNormalizeTransportContext;
  },
): { api?: string | null; baseUrl?: string } | undefined {
  const hasTransportChange = (normalized: { api?: string | null; baseUrl?: string }) =>
    (normalized.api ?? params.context.api) !== params.context.api ||
    (normalized.baseUrl ?? params.context.baseUrl) !== params.context.baseUrl;
  const context = completeProviderRuntimeContext(params);
  const matchedPlugin = resolveProviderHookPlugin(params);
  const normalizedMatched = matchedPlugin?.normalizeTransport?.(context);
  if (normalizedMatched && hasTransportChange(normalizedMatched)) {
    return normalizedMatched;
  }
  if (hasConfiguredModelProvider(params)) {
    return undefined;
  }

  const origin = (url?: string) => (url ? URL.parse(url)?.origin : undefined);
  const requestOrigin = origin(params.context.baseUrl);
  for (const candidate of params.resolveFallbackPlugins?.() ??
    resolveProviderPluginsForHooks(params)) {
    const normalized =
      candidate === matchedPlugin ? undefined : candidate.normalizeTransport?.(context);
    const keepsOrigin =
      !normalized?.baseUrl ||
      (requestOrigin !== undefined && origin(normalized.baseUrl) === requestOrigin);
    if (normalized && hasTransportChange(normalized) && keepsOrigin) {
      return normalized;
    }
  }

  return undefined;
}

export function normalizeProviderConfigWithPlugin(params: {
  provider: string;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  context: ProviderNormalizeConfigContext;
}): ModelProviderConfig | undefined {
  const bundledSurface = resolveBundledProviderPolicySurface(params.provider, {
    manifestRegistry: params.manifestRegistry,
  });
  const normalized = bundledSurface?.normalizeConfig?.(params.context);
  return normalized && normalized !== params.context.providerConfig ? normalized : undefined;
}

export function resolveProviderConfigApiKeyWithPlugin(params: {
  provider: string;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  context: ProviderResolveConfigApiKeyContext;
}): string | undefined {
  const bundledSurface = resolveBundledProviderPolicySurface(params.provider, {
    manifestRegistry: params.manifestRegistry,
  });
  return normalizeOptionalString(bundledSurface?.resolveConfigApiKey?.(params.context));
}

export {
  resolveProviderReasoningOutputModeWithPlugin,
  sanitizeProviderReplayHistoryWithPluginAsync,
  validateProviderReplayTurnsWithPlugin,
} from "./provider-replay-runtime.js";

export const normalizeProviderToolSchemasWithPlugin = toolSchemaHook("normalizeToolSchemas");

export const inspectProviderToolSchemasWithPlugin = toolSchemaHook("inspectToolSchemas");

export function resolveProviderStreamFn(
  params: ProviderRuntimeLookup & {
    runtimeHandle?: ProviderRuntimePluginHandle;
    allowRuntimePluginLoad?: boolean;
    context: ProviderCreateStreamFnContext;
  },
): TransportStream | undefined {
  const plugin =
    params.runtimeHandle?.provider === params.provider
      ? ensureProviderRuntimePluginHandle(params).plugin
      : params.allowRuntimePluginLoad === false
        ? resolveLoadedProviderRuntimePlugin(params)
        : resolveProviderRuntimePlugin(params);
  const streamFn = plugin?.createStreamFn?.(params.context);
  if (!streamFn) {
    return undefined;
  }
  const strip = plugin?.supportsSystemPromptCacheBoundary
    ? undefined
    : createSystemPromptCacheBoundaryStripper();
  if (!strip && !plugin?.resolveRequestOutputTokens && !("resolveOutputTokens" in streamFn)) {
    return streamFn;
  }
  const wrapped: TransportStream = (model, context, options) =>
    streamFn(model, strip ? strip(context) : context, options);
  wrapped.resolveOutputTokens = plugin?.resolveRequestOutputTokens;
  return wrapped;
}

export function resolveProviderTransportTurnStateWithPlugin(
  params: ProviderRuntimeLookup & {
    modelId?: string | null;
    runtimeHandle?: ProviderRuntimePluginHandle;
    allowRuntimePluginLoad?: boolean;
    context: ProviderResolveTransportTurnStateContext;
  },
): ProviderTransportTurnState | undefined {
  const plugin = params.runtimeHandle
    ? ensureProviderRuntimePluginHandle(params).plugin
    : params.allowRuntimePluginLoad === false
      ? resolveLoadedProviderRuntimePlugin(params)
      : resolveProviderRuntimePlugin(params);
  const turnState = plugin?.resolveTransportTurnState?.(params.context) ?? undefined;
  if (params.context.transport !== "websocket") {
    return turnState;
  }
  const legacyPolicy = plugin?.resolveWebSocketSessionPolicy?.(params.context);
  if (!legacyPolicy) {
    return turnState;
  }
  return {
    ...turnState,
    websocket: {
      ...legacyPolicy,
      ...turnState?.websocket,
    },
  };
}

export { prepareProviderRuntimeAuth } from "./provider-runtime-auth.js";

const resolveUsageAuth = asyncRuntimeHook("resolveUsageAuth");
export const resolveProviderUsageAuthWithPlugin = async (
  params: Parameters<typeof resolveUsageAuth>[0],
) => (await resolveUsageAuth(params)) ?? undefined;

export async function resolveProviderUsageSnapshotWithPlugin(
  params: ProviderRuntimeLookup & {
    context: ProviderFetchUsageSnapshotContext;
  },
) {
  const providerHook = resolveProviderRuntimePlugin(params)?.fetchUsageSnapshot;
  if (providerHook) {
    const snapshot = await providerHook(params.context);
    if (snapshot != null) {
      return snapshot;
    }
  }

  if (params.provider === params.context.provider) {
    return undefined;
  }

  const harness = getRegisteredAgentHarness(params.provider)?.harness;
  if (!harness) {
    const workspaceDir =
      params.workspaceDir ?? getActivePluginRegistryWorkspaceDirFromState() ?? process.cwd();
    const { withAgentPluginRegistry } = await import("../agents/runtime-plugins.js");
    const { ensureSelectedAgentHarnessPlugin } =
      await import("../agents/harness/runtime-plugin.js");
    return await withAgentPluginRegistry({
      config: params.config ?? {},
      ...(params.env ? { env: params.env } : {}),
      selections: [{ provider: params.context.provider, modelId: "", runtime: params.provider }],
      workspaceDir,
      run: async (pluginRegistry) => {
        await ensureSelectedAgentHarnessPlugin({
          provider: params.context.provider,
          modelId: "",
          config: params.config,
          agentHarnessId: params.provider,
          workspaceDir,
          pluginRegistry,
        });
        return await getRegisteredAgentHarness(params.provider)?.harness.fetchUsageSnapshot?.(
          params.context,
        );
      },
    });
  }
  return await harness.fetchUsageSnapshot?.(params.context);
}

export type ProviderUsagePluginDescriptor = {
  provider: UsageProviderId;
  displayName: string;
  profileTypes?: readonly string[];
};

export function listProviderUsagePluginDescriptors(params: {
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderUsagePluginDescriptor[] {
  const descriptors = new Map<string, ProviderUsagePluginDescriptor>();
  for (const contract of resolveUsageHookProviderPluginContracts(params)) {
    for (const declaredProviderId of contract.providerIds) {
      const provider = normalizeProviderId(declaredProviderId);
      if (!provider || descriptors.has(provider)) {
        continue;
      }
      descriptors.set(provider, {
        provider,
        displayName: resolveProviderDisplayName(provider, { config: params.config }),
        profileTypes: contract.profileTypes?.[provider],
      });
    }
  }
  return [...descriptors.values()].toSorted((a, b) => a.provider.localeCompare(b.provider));
}

export const resolveProviderCacheTtlEligibility = runtimeHook("isCacheTtlEligible");
export const resolveProviderPromptCacheLifetimeMs = runtimeHook("resolvePromptCacheLifetimeMs");

export function resolveProviderDeprecatedAuthProfileIds(
  params: ProviderRuntimeLookup,
): readonly string[] {
  const metadataSnapshot = getCurrentPluginMetadataSnapshot({
    config: params.config,
    env: params.env,
    workspaceDir: params.workspaceDir,
    allowScopedSnapshot: true,
    allowWorkspaceScopedSnapshot: true,
  });
  return (
    resolveProviderPolicySurface(params.provider, {
      manifestRegistry: metadataSnapshot?.manifestRegistry,
    })?.deprecatedProfileIds ??
    resolveLoadedProviderRuntimePlugin(params)?.deprecatedProfileIds ??
    []
  );
}

export const buildProviderMissingAuthMessageWithPlugin =
  normalizedRuntimeHook("buildMissingAuthMessage");

export const buildProviderUnknownModelHintWithPlugin =
  normalizedRuntimeHook("buildUnknownModelHint");

type ProviderSyntheticAuthParams = ProviderRuntimeLookup & {
  context: ProviderResolveSyntheticAuthContext;
  modelApi?: string;
};

function* resolveSyntheticAuthProviders(
  params: ProviderSyntheticAuthParams,
): Generator<ProviderPlugin> {
  const providerRefs = resolveProviderHookRefs(
    params.provider,
    params.context.providerConfig,
    params.modelApi,
  );
  const matchesSyntheticAuthProvider = (provider: ProviderPlugin) =>
    matchesAnyProviderPluginRef(provider, providerRefs) &&
    Boolean(provider.resolveSyntheticAuth || provider.prepareSyntheticAuth);
  const discoveryPluginIds = [
    ...new Set(
      providerRefs.flatMap(
        (provider) =>
          resolveOwningPluginIdsForProviderRef({
            provider,
            config: params.config,
            workspaceDir: params.workspaceDir,
            env: params.env,
          }) ?? [],
      ),
    ),
  ];
  const discover = (onlyPluginIds?: string[]) =>
    resolvePluginDiscoveryProvidersRuntime({
      config: params.config,
      workspaceDir: params.workspaceDir,
      env: params.env,
      ...(onlyPluginIds ? { onlyPluginIds } : {}),
      discoveryEntriesOnly: true,
      includeSyntheticAuthProviders: true,
      includeManifestModelCatalogProviders: false,
    }).find(matchesSyntheticAuthProvider);
  const discoveryProvider =
    discoveryPluginIds.length > 0 ? discover(discoveryPluginIds) : undefined;
  if (discoveryProvider) {
    yield discoveryProvider;
    return;
  }
  for (const providerRef of providerRefs) {
    const provider = resolveProviderRuntimePlugin({
      ...params,
      provider: providerRef,
      applyAutoEnable: false,
    });
    if (provider?.resolveSyntheticAuth || provider?.prepareSyntheticAuth) {
      yield provider;
    }
  }
  if (discoveryPluginIds.length === 0 && providerRefs.length === 1) {
    const fallbackProvider = discover();
    if (fallbackProvider) {
      yield fallbackProvider;
    }
  }
}

export function resolvePluginOwnedProviderAuth(
  params: ProviderAuthScopeLookup & { profileId?: string; preferredProfile?: string },
) {
  return resolvePluginOwnedProviderAuthWith(params, resolveProviderRuntimePlugin);
}

export function resolveProviderSyntheticAuthWithPlugin(params: ProviderSyntheticAuthParams) {
  if (resolveProviderAuthScope(params) === "plugin") {
    return resolvePluginOwnedProviderAuth(params);
  }
  const captured = readPreparedSyntheticAuthFact(params.context, params);
  if (captured) {
    return captured.result ?? undefined;
  }
  for (const provider of resolveSyntheticAuthProviders(params)) {
    const resolved = resolveSyntheticAuthWithProvider(provider, params.context, params);
    if (resolved) {
      return resolved;
    }
  }
  return undefined;
}

type ProviderSyntheticAuthPreparationParams = ProviderSyntheticAuthParams &
  Parameters<typeof prepareSyntheticAuthWithProvider>[2];

async function prepareSyntheticAuthProviders(
  providers: Iterable<ProviderPlugin>,
  params: ProviderSyntheticAuthPreparationParams,
) {
  params.signal?.throwIfAborted();
  for (const provider of providers) {
    const resolved = await prepareSyntheticAuthWithProvider(provider, params.context, params);
    if (resolved) {
      return resolved;
    }
  }
  return undefined;
}

export async function prepareProviderSyntheticAuthWithPlugin(
  params: ProviderSyntheticAuthPreparationParams,
) {
  params.signal?.throwIfAborted();
  if (resolveProviderAuthScope(params) === "plugin") {
    return resolvePluginOwnedProviderAuth(params);
  }
  const captured = readPreparedSyntheticAuthFact(params.context, params);
  if (captured) {
    return captured.result ?? undefined;
  }
  return await prepareSyntheticAuthProviders(resolveSyntheticAuthProviders(params), params);
}

function resolveExternalSyntheticAuthProviders(params: ProviderSyntheticAuthParams) {
  if (resolveProviderAuthScope(params) === "plugin") {
    return [];
  }
  const providers = [...resolveSyntheticAuthProviders(params)];
  return providers.some((provider) => provider.prepareSyntheticAuth) ? providers : [];
}

export async function prepareProviderExternalAuthWithPlugin(
  params: ProviderSyntheticAuthPreparationParams,
) {
  params.signal?.throwIfAborted();
  if (resolveProviderAuthScope(params) === "plugin") {
    return resolvePluginOwnedProviderAuth(params);
  }
  const captured = readPreparedSyntheticAuthFact(params.context, params);
  return captured
    ? (captured.result ?? undefined)
    : await prepareSyntheticAuthProviders(resolveExternalSyntheticAuthProviders(params), params);
}

export async function captureProviderSyntheticAuthFacts(params: {
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  workspaceDir?: string;
  providerRefs: Iterable<string>;
  signal?: AbortSignal;
}): Promise<PreparedSyntheticAuthFacts> {
  const preparationOwner = {};
  const facts: PreparedSyntheticAuthFact[] = [];
  const providerRefs = [...new Set([...params.providerRefs].map(normalizeProviderId))].toSorted();
  for (const provider of providerRefs) {
    params.signal?.throwIfAborted();
    const lookup = {
      provider,
      config: params.config,
      env: params.env,
      workspaceDir: params.workspaceDir,
      context: {
        config: params.config,
        provider,
        providerConfig: findNormalizedProviderValue(params.config.models?.providers, provider),
      },
    };
    const providers = resolveExternalSyntheticAuthProviders(lookup);
    if (providers.length === 0) {
      continue;
    }
    const result = await prepareSyntheticAuthProviders(providers, {
      ...lookup,
      signal: params.signal,
      preparationOwner,
    });
    facts.push(
      Object.freeze({
        providerRef: provider,
        result: result ? Object.freeze({ ...result }) : null,
      }),
    );
  }
  params.signal?.throwIfAborted();
  return Object.freeze(facts);
}

export function shouldDeferProviderSyntheticProfileAuthWithPlugin(
  params: ProviderRuntimeLookup & {
    context: ProviderDeferSyntheticProfileAuthContext;
    modelApi?: string;
  },
) {
  const providerRefs = resolveProviderHookRefs(
    params.provider,
    params.context.providerConfig,
    params.modelApi,
  );
  for (const providerRef of providerRefs) {
    const resolved = resolveProviderRuntimePlugin({
      ...params,
      provider: providerRef,
    })?.shouldDeferSyntheticProfileAuth?.(params.context);
    if (resolved !== undefined) {
      return resolved;
    }
  }
  return undefined;
}
