import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { sortUniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { getConfiguredDecisionProviderIds } from "../agents/decision-model-setting.js";
import { listExplicitlyDisabledChannelIdsForConfig } from "../channels/config-presence.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveConfiguredChannelPluginIdsAsync,
  resolveDiscoverableScopedChannelPluginIds,
} from "./channel-plugin-ids.js";
import { normalizePluginsConfigWithResolverCore } from "./config-normalization-shared.js";
import {
  hasExplicitHookPolicyConfig,
  normalizePluginsConfig,
  withContextEngineOwner,
} from "./config-state.js";
import { isPluginEnabledByDefaultForPlatform } from "./default-enablement.js";
import { collectEffectiveEnabledPluginIds } from "./effective-plugin-ids.js";
import { addRequiredAgentHarnessPluginIds } from "./gateway-startup-plugin-activation.js";
import {
  blocksPluginStartup,
  collectConfiguredProviderIds,
  collectValidationConfiguredRefs,
  collectValidationConfiguredShorthandModelIds,
  resolveConfiguredSlotPluginIds,
} from "./gateway-startup-plugin-config.js";
import { createInstalledPluginIndexScopeLookup } from "./installed-plugin-index-scope-lookup.js";
import type { PluginManifestRegistry } from "./manifest-registry.js";
import { resolveMemoryBackendPolicyIds } from "./memory-backend.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import { normalizePluginPolicyId } from "./plugin-policy-id.js";
import { createPluginRegistryIdNormalizer } from "./plugin-registry-contributions.js";
import { providesWorkspaceMemoryFeatures } from "./slots.js";
import { collectConfiguredStorageProviderIds } from "./storage-provider-manifest.js";
import { collectConfiguredWorkerProviderIds } from "./worker-provider-config.js";

export type LocalAgentPluginScopeOptions = {
  model?: string;
  channelIds?: readonly string[];
};

export async function resolveLocalAgentPluginIdsAsync(params: {
  config: OpenClawConfig;
  activationSourceConfig?: OpenClawConfig;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  metadataSnapshot?: PluginMetadataSnapshot;
  manifestRegistry?: PluginManifestRegistry;
  localAgent?: LocalAgentPluginScopeOptions;
  platform?: NodeJS.Platform;
}): Promise<string[]> {
  const activationSourceConfig = params.activationSourceConfig ?? params.config;
  const index = params.metadataSnapshot?.index;
  const manifestRegistry = params.manifestRegistry ?? params.metadataSnapshot?.manifestRegistry;
  const lookup = index ? createInstalledPluginIndexScopeLookup(index) : undefined;
  const normalizePluginId =
    params.metadataSnapshot?.normalizePluginId ??
    (index
      ? createPluginRegistryIdNormalizer(index, { manifestRegistry })
      : (pluginId: string) => normalizePluginPolicyId(pluginId));

  const basePluginsConfig = index
    ? withContextEngineOwner(
        normalizePluginsConfigWithResolverCore(params.config.plugins, normalizePluginId),
        index.plugins,
        normalizePluginId,
      )
    : normalizePluginsConfig(params.config.plugins);
  const activationSourcePlugins = index
    ? withContextEngineOwner(
        normalizePluginsConfigWithResolverCore(activationSourceConfig.plugins, normalizePluginId),
        index.plugins,
        normalizePluginId,
      )
    : normalizePluginsConfig(activationSourceConfig.plugins);

  if (!basePluginsConfig.enabled || !activationSourcePlugins.enabled) {
    return [];
  }

  const pluginIds = new Set<string>();
  const isBlocked = (pluginId: string): boolean =>
    blocksPluginStartup({
      pluginId,
      pluginsConfig: basePluginsConfig,
      activationSourcePlugins,
    });
  const isAllowedByRestrictiveAllowlist = (pluginId: string): boolean => {
    const allow = basePluginsConfig.allow;
    if (allow.length === 0) {
      return true;
    }
    return allow.includes(normalizePluginPolicyId(pluginId));
  };
  const addIfAllowed = (pluginId: string | undefined, options?: { respectAllowlist?: boolean }) => {
    const trimmed = pluginId?.trim();
    if (!trimmed) {
      return;
    }
    const normalized = normalizePluginId(trimmed);
    if (isBlocked(normalized)) {
      return;
    }
    if (options?.respectAllowlist !== false && !isAllowedByRestrictiveAllowlist(normalized)) {
      return;
    }
    pluginIds.add(normalized);
  };

  for (const enabledId of collectEffectiveEnabledPluginIds(basePluginsConfig)) {
    addIfAllowed(enabledId, { respectAllowlist: false });
  }
  for (const [pluginId, entry] of Object.entries(activationSourcePlugins.entries)) {
    if (entry?.enabled === true || hasExplicitHookPolicyConfig(entry)) {
      addIfAllowed(pluginId);
    }
  }

  const { memorySlot: memorySlotPluginId, contextEngineSlot: contextEnginePluginId } =
    resolveConfiguredSlotPluginIds({
      activationSourceConfig,
      activationSourcePlugins,
      normalizePluginId,
      plugins: index?.plugins ?? [],
    });
  addIfAllowed(memorySlotPluginId, { respectAllowlist: false });
  if (index) {
    for (const plugin of index.plugins) {
      if (
        plugin.startup.memory &&
        providesWorkspaceMemoryFeatures(plugin.origin, plugin.pluginId, memorySlotPluginId)
      ) {
        addIfAllowed(plugin.pluginId);
      }
    }
  }
  if (memorySlotPluginId && manifestRegistry) {
    for (const backendId of resolveMemoryBackendPolicyIds({
      ownerId: memorySlotPluginId,
      entries: activationSourcePlugins.entries,
      allow: activationSourcePlugins.allow,
      deny: activationSourcePlugins.deny,
      manifests: manifestRegistry.plugins,
      normalizeId: normalizePluginPolicyId,
    })) {
      addIfAllowed(backendId, { respectAllowlist: false });
    }
  }
  addIfAllowed(contextEnginePluginId, { respectAllowlist: false });

  const validationRefs = collectValidationConfiguredRefs(activationSourceConfig);
  const configuredProviderIds = new Set<string>([
    ...collectConfiguredProviderIds(activationSourceConfig),
    ...validationRefs.providerIds,
    ...getConfiguredDecisionProviderIds(activationSourceConfig),
    ...collectConfiguredStorageProviderIds(activationSourceConfig),
    ...collectConfiguredWorkerProviderIds(activationSourceConfig),
  ]);
  const shorthandModelRefs = [...validationRefs.shorthandModelRefs];
  const cliModel = params.localAgent?.model?.trim();
  if (cliModel) {
    const slashIndex = cliModel.indexOf("/");
    if (slashIndex > 0) {
      const cliProvider = normalizeOptionalLowercaseString(cliModel.slice(0, slashIndex));
      if (cliProvider) {
        configuredProviderIds.add(cliProvider);
      }
    } else {
      shorthandModelRefs.push(cliModel);
    }
  }
  const shorthandModelIds = collectValidationConfiguredShorthandModelIds(shorthandModelRefs);

  if (lookup) {
    const providerOwners = new Set<string>();
    const providerIdList = [...configuredProviderIds];
    lookup.addProviderContributionOwners(providerOwners, providerIdList);
    lookup.addShorthandModelOwners(providerOwners, shorthandModelIds);
    for (const ownerId of providerOwners) {
      addIfAllowed(ownerId);
    }
  } else {
    for (const providerId of configuredProviderIds) {
      addIfAllowed(providerId);
    }
  }

  if (manifestRegistry && configuredProviderIds.size > 0) {
    for (const manifest of manifestRegistry.plugins) {
      if (
        manifest.cliBackends.some((backendId) => {
          const normalized = normalizeOptionalLowercaseString(backendId);
          return normalized ? configuredProviderIds.has(normalized) : false;
        })
      ) {
        addIfAllowed(manifest.id);
      }
    }
  }

  if (index) {
    const harnessPluginIds = new Set<string>();
    addRequiredAgentHarnessPluginIds(harnessPluginIds, {
      activationSourceConfig,
      config: params.config,
      index,
      pluginsConfig: basePluginsConfig,
      activationSource: {
        plugins: activationSourcePlugins,
        rootConfig: activationSourceConfig,
      },
      env: params.env,
      platform: params.platform,
    });
    for (const harnessPluginId of harnessPluginIds) {
      addIfAllowed(harnessPluginId);
    }
  }

  const configuredChannelPluginIds = await resolveConfiguredChannelPluginIdsAsync({
    config: params.config,
    activationSourceConfig,
    workspaceDir: params.workspaceDir,
    env: params.env,
    manifestRecords: params.metadataSnapshot?.plugins,
    discovery: params.metadataSnapshot?.discovery,
  });
  for (const ownerId of configuredChannelPluginIds) {
    addIfAllowed(ownerId, { respectAllowlist: false });
  }

  const requestedChannelIds = (params.localAgent?.channelIds ?? [])
    .map((id) => normalizeOptionalLowercaseString(id))
    .filter((id): id is string => Boolean(id));
  const explicitlyDisabledChannels = new Set([
    ...listExplicitlyDisabledChannelIdsForConfig(params.config),
    ...listExplicitlyDisabledChannelIdsForConfig(activationSourceConfig),
  ]);
  const activeRequestedChannelIds = requestedChannelIds.filter(
    (id) => !explicitlyDisabledChannels.has(id),
  );
  if (activeRequestedChannelIds.length > 0) {
    const scopedChannelPluginIds = resolveDiscoverableScopedChannelPluginIds({
      config: params.config,
      activationSourceConfig,
      channelIds: activeRequestedChannelIds,
      workspaceDir: params.workspaceDir,
      env: params.env,
      manifestRecords: manifestRegistry?.plugins,
    });
    for (const ownerId of scopedChannelPluginIds) {
      addIfAllowed(ownerId, { respectAllowlist: false });
    }
  }

  if (manifestRegistry) {
    for (const manifest of manifestRegistry.plugins) {
      if (
        manifest.activation?.onStartup === true &&
        manifest.activation?.onCapabilities?.includes("hook") &&
        isPluginEnabledByDefaultForPlatform(manifest, params.platform)
      ) {
        addIfAllowed(manifest.id);
      }
    }
  }

  return sortUniqueStrings(pluginIds);
}
