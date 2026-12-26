import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { getConfiguredDecisionProviderIds } from "../agents/decision-model-setting.js";
import { collectConfiguredAgentHarnessRuntimes } from "../agents/harness-runtimes.js";
import {
  listExplicitlyDisabledChannelIdsForConfig,
  type AmbientEnvTriggerPolicy,
} from "../channels/config-presence.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listGatewayActivatedChannelIds } from "./channel-presence-policy.js";
import { canStartConfiguredChannelPlugin } from "./channel-startup-policy.js";
import {
  normalizePluginsConfigWithResolverCore,
  type NormalizePluginId,
} from "./config-normalization-shared.js";
import {
  resolveEffectivePluginActivationState,
  resolveSelectedContextEnginePluginIdFromConfig,
  withContextEngineOwner,
} from "./config-state.js";
import { isPluginEnabledByDefaultForPlatform } from "./default-enablement.js";
import type { PluginDiscoveryResult } from "./discovery.js";
import { canStartGatewayStartupPlugin } from "./gateway-startup-plugin-activation.js";
import {
  resolveMemorySlotStartupPluginId,
  shouldConsiderForGatewayStartup,
} from "./gateway-startup-plugin-config.js";
import type { GatewayStartupPluginPlan } from "./gateway-startup-plugin-contracts.js";
import {
  collectConfiguredAgentModelProviderIds,
  collectConfiguredGenerationProviderIds,
  collectConfiguredMemoryEmbeddingProviderIds,
  collectConfiguredVoiceProviderIds,
  collectConfiguredWebSearchProviderIds,
  isWebSearchProviderAutoSelected,
} from "./gateway-startup-plugin-providers.js";
import { collectConfiguredSpeechProviderIds } from "./gateway-startup-speech-providers.js";
import type { PluginManifestRegistry } from "./manifest-registry.js";
import { hasNonEmptyManifestEnvCandidate } from "./manifest-tool-availability.js";
import { resolveMemoryBackendPolicyIds } from "./memory-backend.js";
import { normalizePluginPolicyId } from "./plugin-policy-id.js";
import { createPluginRegistryIdNormalizer } from "./plugin-registry-contributions.js";
import type { PluginRegistrySnapshot } from "./plugin-registry-snapshot.js";
import { collectConfiguredStorageProviderIds } from "./storage-provider-manifest.js";
import { collectConfiguredWorkerProviderIds } from "./worker-provider-config.js";
import { normalizeWorkerProviderIds } from "./worker-provider-id.js";

function collectConfiguredAuthProviderIds(
  config: OpenClawConfig,
  manifestRegistry: PluginManifestRegistry,
  env: NodeJS.ProcessEnv,
): ReadonlySet<string> {
  const providerIds = new Set<string>();
  const profiles = config.auth?.profiles;
  if (isRecord(profiles)) {
    for (const profile of Object.values(profiles)) {
      if (isRecord(profile) && typeof profile.provider === "string") {
        const normalized = normalizeProviderId(profile.provider);
        if (normalized) {
          providerIds.add(normalized);
        }
      }
    }
  }
  const providers = config.models?.providers;
  if (isRecord(providers)) {
    for (const [providerId, provider] of Object.entries(providers)) {
      if (isRecord(provider)) {
        const normalized = normalizeProviderId(providerId);
        if (normalized) {
          providerIds.add(normalized);
        }
      }
    }
  }
  for (const manifest of manifestRegistry.plugins) {
    for (const provider of manifest.setup?.providers ?? []) {
      if (hasNonEmptyManifestEnvCandidate(env, provider.envVars ?? [])) {
        const normalized = normalizeProviderId(provider.id);
        if (normalized) {
          providerIds.add(normalized);
        }
      }
    }
  }
  return providerIds;
}

function resolveChannelPluginIdsFromRegistry(params: {
  manifestRegistry: PluginManifestRegistry;
}): string[] {
  const { manifestRegistry } = params;
  return manifestRegistry.plugins
    .filter((plugin) => plugin.channels.length > 0)
    .map((plugin) => plugin.id);
}

export function resolveGatewayStartupPluginPlanFromRegistry(params: {
  config: OpenClawConfig;
  activationSourceConfig?: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  index: PluginRegistrySnapshot;
  manifestRegistry: PluginManifestRegistry;
  normalizePluginId?: NormalizePluginId;
  workerProviderIds?: readonly string[];
  preparedAuthProviderIds?: ReadonlySet<string>;
  discovery?: PluginDiscoveryResult;
  platform?: NodeJS.Platform;
  ambientEnvTriggers?: AmbientEnvTriggerPolicy;
}): GatewayStartupPluginPlan {
  const channelPluginIds = resolveChannelPluginIdsFromRegistry({
    manifestRegistry: params.manifestRegistry,
  });
  const activationSourceConfig = params.activationSourceConfig ?? params.config;
  const configuredChannelIds = new Set(
    listGatewayActivatedChannelIds({
      config: params.config,
      activationSourceConfig,
      env: params.env,
      ambientEnvTriggers: params.ambientEnvTriggers,
      manifestRecords: params.manifestRegistry.plugins,
      discovery: params.discovery,
    }),
  );
  const normalizePluginId =
    params.normalizePluginId ??
    createPluginRegistryIdNormalizer(params.index, { manifestRegistry: params.manifestRegistry });
  const pluginsConfig = withContextEngineOwner(
    normalizePluginsConfigWithResolverCore(params.config.plugins, normalizePluginId),
    params.index.plugins,
    normalizePluginId,
  );
  const activationSourcePlugins = withContextEngineOwner(
    normalizePluginsConfigWithResolverCore(activationSourceConfig.plugins, normalizePluginId),
    params.index.plugins,
    normalizePluginId,
  );
  const activationSource = {
    plugins: activationSourcePlugins,
    rootConfig: activationSourceConfig,
  };
  const manifestLookup = new Map(
    params.manifestRegistry.plugins.map((plugin) => [plugin.id, plugin]),
  );
  const explicitlyDisabledChannelIds = new Set(
    listExplicitlyDisabledChannelIdsForConfig(params.config),
  );
  const configuredSpeechProviderIds = collectConfiguredSpeechProviderIds(activationSourceConfig);
  const startupParams = {
    config: params.config,
    hasConfiguredChannels: configuredChannelIds.size > 0,
    pluginsConfig,
    activationSource,
    env: params.env,
    requiredAgentHarnessRuntimes: new Set(
      collectConfiguredAgentHarnessRuntimes(activationSourceConfig),
    ),
    configuredSpeechProviderIds,
    autoSelectSpeechProvider: configuredSpeechProviderIds.size === 0,
    configuredWebSearchProviderIds: collectConfiguredWebSearchProviderIds(activationSourceConfig),
    autoSelectWebSearchProvider: isWebSearchProviderAutoSelected(activationSourceConfig),
    configuredModelProviderIds: collectConfiguredAgentModelProviderIds(
      activationSourceConfig,
      params.manifestRegistry,
    ),
    configuredAuthProviderIds: collectConfiguredAuthProviderIds(
      activationSourceConfig,
      params.manifestRegistry,
      params.env,
    ),
    preparedAuthProviderIds: params.preparedAuthProviderIds,
    configuredGenerationProviderIds: collectConfiguredGenerationProviderIds(activationSourceConfig),
    configuredVoiceProviderIds: collectConfiguredVoiceProviderIds(activationSourceConfig),
    configuredMemoryEmbeddingProviderIds:
      collectConfiguredMemoryEmbeddingProviderIds(activationSourceConfig),
    configuredDecisionProviderIds: new Set(
      getConfiguredDecisionProviderIds(activationSourceConfig),
    ),
    configuredWorkerProviderIds: new Set([
      ...collectConfiguredWorkerProviderIds(activationSourceConfig),
      ...normalizeWorkerProviderIds(params.workerProviderIds ?? []),
    ]),
    configuredStorageProviderIds: new Set(
      collectConfiguredStorageProviderIds(activationSourceConfig),
    ),
    platform: params.platform,
  };
  const memorySlotStartupPluginId = resolveMemorySlotStartupPluginId({
    activationSourceConfig,
    activationSourcePlugins,
    normalizePluginId,
  });
  const memoryBackendStartupPolicyIds = new Set(
    memorySlotStartupPluginId
      ? resolveMemoryBackendPolicyIds({
          ownerId: memorySlotStartupPluginId,
          entries: activationSourcePlugins.entries,
          allow: activationSourcePlugins.allow,
          deny: activationSourcePlugins.deny,
          manifests: params.manifestRegistry.plugins,
          normalizeId: normalizePluginPolicyId,
        })
      : [],
  );
  const contextEngineSlotStartupPluginId = resolveSelectedContextEnginePluginIdFromConfig(
    activationSourcePlugins,
    activationSourcePlugins.slots.contextEngine,
    params.index.plugins,
    normalizePluginId,
  );
  const pluginIds: string[] = [];
  for (const plugin of params.index.plugins) {
    const policyId = normalizePluginPolicyId(plugin.pluginId);
    const manifest = manifestLookup.get(plugin.pluginId);
    const manifestChannelIds = manifest?.channels ?? [];
    const hasEnabledManifestChannel =
      manifest?.channels?.some((channelId) => {
        const normalizedChannelId = normalizeOptionalLowercaseString(channelId);
        return normalizedChannelId ? !explicitlyDisabledChannelIds.has(normalizedChannelId) : false;
      }) ?? false;
    const hasExplicitlyEnabledNonBundledChannel =
      plugin.origin !== "bundled" &&
      hasEnabledManifestChannel &&
      pluginsConfig.entries[policyId]?.enabled === true &&
      !pluginsConfig.deny.includes(policyId);
    if (
      manifestChannelIds.some((channelId) => configuredChannelIds.has(channelId)) ||
      hasExplicitlyEnabledNonBundledChannel
    ) {
      const canStartConfiguredChannel = canStartConfiguredChannelPlugin({
        id: plugin.pluginId,
        origin: plugin.origin,
        channelIds:
          plugin.origin === "bundled" ? manifestChannelIds : plugin.contributions?.channels,
        config: params.config,
        pluginsConfig,
        activationSource,
      });
      if (canStartConfiguredChannel) {
        pluginIds.push(plugin.pluginId);
      }
      continue;
    }
    if (canStartGatewayStartupPlugin({ ...startupParams, plugin, manifest })) {
      pluginIds.push(plugin.pluginId);
      continue;
    }
    if (
      !shouldConsiderForGatewayStartup({
        plugin,
        manifest,
        memorySlotStartupPluginId,
        memoryBackendStartupPolicyIds,
        contextEngineSlotStartupPluginId,
      })
    ) {
      continue;
    }
    const isSourceExternalPlugin =
      plugin.origin === "bundled" && plugin.packageBuild?.bundledDist === false;
    const startupPolicyOrigin = isSourceExternalPlugin ? "workspace" : plugin.origin;
    const activationState = resolveEffectivePluginActivationState({
      id: plugin.pluginId,
      origin: startupPolicyOrigin,
      channelIds: plugin.contributions?.channels,
      config: pluginsConfig,
      rootConfig: params.config,
      enabledByDefault: isPluginEnabledByDefaultForPlatform(plugin, params.platform),
      activationSource,
    });
    if (!activationState.enabled) {
      continue;
    }
    if (
      startupPolicyOrigin !== "bundled"
        ? activationState.explicitlyEnabled
        : activationState.source === "explicit" || activationState.source === "default"
    ) {
      pluginIds.push(plugin.pluginId);
    }
  }
  return {
    channelPluginIds,
    pluginIds,
  };
}
