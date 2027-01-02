import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asOptionalObjectRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { listAgentEntries } from "../agents/agent-scope-config.js";
import { getConfiguredDecisionProviderIds } from "../agents/decision-model-setting.js";
import { collectConfiguredAgentHarnessRuntimes } from "../agents/harness-runtimes.js";
import type { AmbientEnvTriggerPolicy } from "../channels/config-presence.js";
import { normalizePluginId, normalizePluginsConfig } from "../plugins/config-state.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import type { PluginDiscoveryResult } from "../plugins/discovery.js";
import { collectConfiguredSpeechProviderIds } from "../plugins/gateway-startup-speech-providers.js";
import { resolveInstalledPluginIndexPolicyHash } from "../plugins/installed-plugin-index-policy.js";
import type { PluginManifestRecord, PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { isNativeSessionCatalogOptOutOnly } from "../plugins/native-session-catalog-config.js";
import { loadPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { resolveOwningPluginIdsForModelRef } from "../plugins/providers.js";
import {
  resolvePluginSetupAutoEnableReasons,
  resolvePluginSetupRegistryAsync,
} from "../plugins/setup-registry.js";
import {
  collectConfiguredStorageProviderIds,
  listBundledStorageProviderOwners,
} from "../plugins/storage-provider-manifest.js";
import { collectConfiguredWorkerProviderIds } from "../plugins/worker-provider-config.js";
import { listBundledWorkerProviderOwners } from "../plugins/worker-provider-manifest.js";
import { isKernelOwnedChannelConfigKey } from "./channel-config-keys.js";
import {
  collectAutoEnableChannelIds,
  resolveConfiguredChannelAutoEnableCandidates,
  type ConfiguredPluginAutoEnableParams,
} from "./plugin-auto-enable.channels.js";
import {
  hasMaterialPluginEntryConfig,
  needsPluginAllowlistRepair,
  resolveAutoEnablePreferOverIds,
} from "./plugin-auto-enable.materialize.js";
import type { PluginAutoEnableCandidate } from "./plugin-auto-enable.types.js";
import { resolveConfiguredTalkRealtimeProviderId } from "./talk.js";
import type { OpenClawConfig } from "./types.openclaw.js";

const EMPTY_PLUGIN_MANIFEST_REGISTRY: PluginManifestRegistry = {
  plugins: [],
  diagnostics: [],
};

function resolveAutoEnableProviderPluginIds(
  registry: PluginManifestRegistry,
): Readonly<Record<string, string>> {
  const entries = new Map<string, string>();
  for (const plugin of registry.plugins) {
    for (const providerId of plugin.autoEnableWhenConfiguredProviders ?? []) {
      if (!entries.has(providerId)) {
        entries.set(providerId, plugin.id);
      }
    }
  }
  return Object.fromEntries(entries);
}

function collectConfiguredProviderIds(cfg: OpenClawConfig, modelRefs: ReadonlySet<string>) {
  const ids = new Set(
    Object.keys(asOptionalObjectRecord(cfg.models?.providers) ?? {}).map(normalizeProviderId),
  );
  const profiles = cfg.auth?.profiles;
  if (profiles && typeof profiles === "object") {
    for (const profile of Object.values(profiles)) {
      if (isRecord(profile)) {
        ids.add(normalizeProviderId(profile.provider ?? ""));
      }
    }
  }
  for (const ref of modelRefs) {
    const slash = ref.indexOf("/");
    if (slash > 0) {
      ids.add(normalizeProviderId(ref.slice(0, slash)));
    }
  }
  return ids;
}

function hasPluginOwnedToolConfig(cfg: OpenClawConfig, plugin: PluginManifestRecord): boolean {
  const entry = cfg.plugins?.entries?.[plugin.id];
  const pluginConfig = entry?.config;
  if (isNativeSessionCatalogOptOutOnly(plugin.id, entry) || !isRecord(pluginConfig)) {
    return false;
  }
  const properties = isRecord(plugin.configSchema) ? plugin.configSchema.properties : undefined;
  return (
    isRecord(properties) &&
    Object.keys(properties).some(
      (key) => key !== "webSearch" && key !== "webFetch" && pluginConfig[key] !== undefined,
    )
  );
}

function resolvePluginIdForConfiguredWebProvider(
  providerId: string | undefined,
  registry: PluginManifestRegistry,
  contract: "webSearchProviders" | "webFetchProviders",
): string | undefined {
  const normalizedProviderId = normalizeOptionalLowercaseString(providerId);
  if (!normalizedProviderId) {
    return undefined;
  }
  return registry.plugins.find(
    (plugin) =>
      (contract !== "webFetchProviders" || plugin.origin === "bundled") &&
      (plugin.contracts?.[contract] ?? []).some(
        (candidate) => normalizeOptionalLowercaseString(candidate) === normalizedProviderId,
      ),
  )?.id;
}

function hasConfiguredPluginConfigEntry(cfg: OpenClawConfig): boolean {
  return Object.values(asOptionalObjectRecord(cfg.plugins?.entries) ?? {}).some(
    (entry) => isRecord(entry) && isRecord(entry.config),
  );
}

function listContainsNormalized(value: unknown, expected: string): boolean {
  return (
    Array.isArray(value) &&
    value.some((entry) => normalizeOptionalLowercaseString(entry) === expected)
  );
}

function toolPolicyReferencesBrowser(value: unknown): boolean {
  return (
    isRecord(value) &&
    (listContainsNormalized(value.allow, "browser") ||
      listContainsNormalized(value.alsoAllow, "browser"))
  );
}

function hasBrowserSetupAutoEnableRelevantConfig(cfg: OpenClawConfig): boolean {
  if (cfg.browser?.enabled === false || cfg.plugins?.entries?.browser?.enabled === false) {
    return false;
  }
  const entries = asOptionalObjectRecord(cfg.plugins?.entries);
  return (
    isRecord(cfg.browser) ||
    (entries !== undefined && Object.hasOwn(entries, "browser")) ||
    toolPolicyReferencesBrowser(cfg.tools) ||
    listAgentEntries(cfg).some((entry) => toolPolicyReferencesBrowser(entry.tools))
  );
}

function hasAcpxSetupAutoEnableRelevantConfig(cfg: OpenClawConfig): boolean {
  if (cfg.plugins?.entries?.acpx?.enabled === false || !isRecord(cfg.acp)) {
    return false;
  }
  const backend = normalizeOptionalLowercaseString(cfg.acp.backend);
  const configured =
    cfg.acp.enabled === true ||
    (isRecord(cfg.acp.dispatch) && cfg.acp.dispatch.enabled === true) ||
    backend === "acpx";
  return configured && (!backend || backend === "acpx");
}

function resolveRelevantSetupAutoEnablePluginIds(
  cfg: OpenClawConfig,
  registry: PluginManifestRegistry,
  env: NodeJS.ProcessEnv,
  scopedAllowlist = false,
): string[] {
  const pluginIds = new Set(
    Object.keys(asOptionalObjectRecord(cfg.plugins?.entries) ?? {})
      .map((pluginId) => pluginId.trim())
      .filter((pluginId) => pluginId && cfg.plugins?.entries?.[pluginId]?.enabled !== false),
  );
  if (hasBrowserSetupAutoEnableRelevantConfig(cfg)) {
    pluginIds.add("browser");
  }
  if (hasAcpxSetupAutoEnableRelevantConfig(cfg)) {
    pluginIds.add("acpx");
  }
  const policy = normalizePluginsConfig(cfg.plugins);
  return [...pluginIds]
    .filter((pluginId) => {
      const plugin = registry.plugins.find((record) => record.id === pluginId);
      return (
        policy.entries[pluginId]?.enabled !== true ||
        (!scopedAllowlist && needsPluginAllowlistRepair(cfg, policy, pluginId)) ||
        !plugin ||
        (plugin.origin === "bundled" && plugin.channels.length > 0) ||
        resolveAutoEnablePreferOverIds(plugin, pluginId, env).length > 0
      );
    })
    .toSorted((left, right) => left.localeCompare(right));
}

export function hasSetupAutoEnableRelevantConfig(cfg: OpenClawConfig): boolean {
  return (
    hasConfiguredPluginConfigEntry(cfg) ||
    hasBrowserSetupAutoEnableRelevantConfig(cfg) ||
    hasAcpxSetupAutoEnableRelevantConfig(cfg)
  );
}

export async function preparePluginAutoEnableSetup(params: {
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  manifestRegistry?: PluginManifestRegistry;
  scopedAllowlist?: boolean;
  assertCurrent?: () => void;
}): Promise<void> {
  if (
    params.config.plugins?.enabled === false ||
    !hasSetupAutoEnableRelevantConfig(params.config)
  ) {
    return;
  }
  const env = params.env ?? process.env;
  const registry = resolvePluginAutoEnableManifestRegistry({ ...params, env });
  await resolvePluginSetupRegistryAsync({
    ...params,
    manifestRegistry: registry,
    pluginIds: resolveRelevantSetupAutoEnablePluginIds(
      params.config,
      registry,
      env,
      params.scopedAllowlist,
    ),
  });
}

function hasPluginAllowlistWithMaterialEntries(cfg: OpenClawConfig): boolean {
  if (!Array.isArray(cfg.plugins?.allow) || cfg.plugins.allow.length === 0) {
    return false;
  }
  const entries = asOptionalObjectRecord(cfg.plugins?.entries);
  return entries !== undefined && Object.values(entries).some(hasMaterialPluginEntryConfig);
}

function hasEnabledWebProvider(
  section: { enabled?: boolean; provider?: unknown } | undefined,
): boolean {
  return section?.enabled !== false && Boolean(normalizeOptionalLowercaseString(section?.provider));
}

function hasNonFetchAutoEnableTrigger(
  cfg: OpenClawConfig,
  configuredChannelIds: readonly string[] = [],
): boolean {
  return (
    hasPluginAllowlistWithMaterialEntries(cfg) ||
    hasSetupAutoEnableRelevantConfig(cfg) ||
    configuredChannelIds.length > 0 ||
    getConfiguredDecisionProviderIds(cfg).length > 0 ||
    Object.keys(cfg.auth?.profiles ?? {}).length > 0 ||
    Object.keys(cfg.models?.providers ?? {}).length > 0 ||
    collectConfiguredModelRefs(cfg, { includeChannelModelOverrides: false }).length > 0 ||
    collectConfiguredAgentHarnessRuntimes(cfg).length > 0 ||
    collectConfiguredSpeechProviderIds(cfg).size > 0 ||
    Boolean(resolveConfiguredTalkRealtimeProviderId(cfg)) ||
    collectConfiguredWorkerProviderIds(cfg).length > 0 ||
    collectConfiguredStorageProviderIds(cfg).length > 0 ||
    hasEnabledWebProvider(cfg.tools?.web?.search)
  );
}

function hasNonFetchManifestTrigger(cfg: OpenClawConfig): boolean {
  if (hasNonFetchAutoEnableTrigger(cfg)) {
    return true;
  }
  const configuredChannels = cfg.channels as Record<string, unknown> | undefined;
  if (!configuredChannels || typeof configuredChannels !== "object") {
    return false;
  }
  return Object.keys(configuredChannels).some((key) => !isKernelOwnedChannelConfigKey(key));
}

export function configMayNeedPluginAutoEnable(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): boolean {
  return resolvePluginAutoEnableReadiness(cfg, env).mayNeedAutoEnable;
}

export function resolvePluginAutoEnableReadiness(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  discovery?: PluginDiscoveryResult,
  ambientEnvTriggers?: AmbientEnvTriggerPolicy,
): { mayNeedAutoEnable: boolean; configuredChannelIds: string[] } {
  if (cfg.plugins?.enabled === false) {
    return { mayNeedAutoEnable: false, configuredChannelIds: [] };
  }
  const configuredChannelIds = collectAutoEnableChannelIds(cfg, env, discovery, ambientEnvTriggers);
  return {
    mayNeedAutoEnable:
      hasNonFetchAutoEnableTrigger(cfg, configuredChannelIds) ||
      hasEnabledWebProvider(cfg.tools?.web?.fetch),
    configuredChannelIds,
  };
}

export function resolveConfiguredPluginAutoEnableCandidates(
  params: ConfiguredPluginAutoEnableParams,
): PluginAutoEnableCandidate[] {
  const changes = resolveConfiguredChannelAutoEnableCandidates(params);
  const findMatchingPluginIds = (
    value: string,
    selectValues: (plugin: PluginManifestRecord) => readonly string[],
  ): string[] => {
    const normalized = normalizeOptionalLowercaseString(value);
    return normalized
      ? params.registry.plugins
          .filter((plugin) =>
            selectValues(plugin).some(
              (candidate) => normalizeOptionalLowercaseString(candidate) === normalized,
            ),
          )
          .map((plugin) => plugin.id)
          .toSorted((left, right) => left.localeCompare(right))
      : [];
  };

  const modelRefs = new Set(
    collectConfiguredModelRefs(params.config, { includeChannelModelOverrides: false }).map(
      ({ value }) => value,
    ),
  );
  const providerClaims = Object.entries(resolveAutoEnableProviderPluginIds(params.registry));
  if (providerClaims.length > 0) {
    const configuredProviders = collectConfiguredProviderIds(params.config, modelRefs);
    for (const [providerId, pluginId] of providerClaims) {
      if (configuredProviders.has(normalizeProviderId(providerId))) {
        changes.push({ pluginId, kind: "provider-auth-configured", providerId });
      }
    }
  }

  const configuredModelPluginIds = new Set<string>();
  for (const modelRef of modelRefs) {
    const owningPluginIds = resolveOwningPluginIdsForModelRef({
      model: modelRef,
      config: params.config,
      env: params.env,
      manifestRegistry: params.registry,
    });
    const pluginId = owningPluginIds?.length === 1 ? owningPluginIds[0] : undefined;
    if (!pluginId || configuredModelPluginIds.has(pluginId)) {
      continue;
    }
    configuredModelPluginIds.add(pluginId);
    changes.push({ pluginId, kind: "provider-model-configured", modelRef });
  }

  for (const providerId of collectConfiguredSpeechProviderIds(params.config)) {
    for (const pluginId of findMatchingPluginIds(
      providerId,
      (plugin) => plugin.contracts?.speechProviders ?? [],
    )) {
      changes.push({ pluginId, kind: "speech-provider-selected", providerId });
    }
  }

  const realtimeProviderId = resolveConfiguredTalkRealtimeProviderId(params.config);
  if (realtimeProviderId) {
    for (const plugin of params.registry.plugins) {
      if (!plugin.contracts?.realtimeVoiceProviders?.includes(realtimeProviderId.toLowerCase())) {
        continue;
      }
      changes.push({
        pluginId: plugin.id,
        kind: "setup-auto-enable",
        reason: `${realtimeProviderId} realtime voice provider selected`,
      });
    }
  }

  for (const { pluginId, providerId } of listBundledWorkerProviderOwners(
    params.registry,
    collectConfiguredWorkerProviderIds(params.config),
  )) {
    changes.push({ pluginId, kind: "worker-provider-selected", providerId });
  }
  for (const { pluginId, providerId } of listBundledStorageProviderOwners(
    params.registry,
    collectConfiguredStorageProviderIds(params.config),
  )) {
    changes.push({ pluginId, kind: "storage-provider-selected", providerId });
  }

  const decisionProviderIds = new Set(getConfiguredDecisionProviderIds(params.config));
  if (decisionProviderIds.size > 0) {
    for (const plugin of params.registry.plugins) {
      for (const providerId of plugin.contracts?.decisionProviders ?? []) {
        if (decisionProviderIds.has(providerId)) {
          changes.push({ pluginId: plugin.id, kind: "decision-provider-selected", providerId });
        }
      }
    }
  }

  for (const runtime of collectConfiguredAgentHarnessRuntimes(params.config)) {
    for (const pluginId of findMatchingPluginIds(runtime, (plugin) => [
      ...(plugin.activation?.onAgentHarnesses ?? []),
      ...(plugin.cliBackends ?? []),
    ])) {
      changes.push({ pluginId, kind: "agent-harness-runtime-configured", runtime });
    }
  }

  const webSearchConfig = params.config.tools?.web?.search;
  for (const [contract, kind, provider] of [
    [
      "webSearchProviders",
      "web-search-provider-selected",
      webSearchConfig?.enabled !== false ? webSearchConfig?.provider : undefined,
    ],
    ["webFetchProviders", "web-fetch-provider-selected", params.config.tools?.web?.fetch?.provider],
  ] as const) {
    const providerId = typeof provider === "string" ? provider : undefined;
    const pluginId = resolvePluginIdForConfiguredWebProvider(providerId, params.registry, contract);
    if (pluginId) {
      if (
        contract === "webFetchProviders" &&
        needsPluginAllowlistRepair(
          params.config,
          normalizePluginsConfig(params.config.plugins),
          normalizePluginId(pluginId),
        ) &&
        !hasNonFetchAutoEnableTrigger(params.config, params.configuredChannelIds)
      ) {
        continue;
      }
      changes.push({
        pluginId,
        kind,
        providerId: normalizeOptionalLowercaseString(providerId) ?? "",
      });
    }
  }

  if (hasSetupAutoEnableRelevantConfig(params.config)) {
    for (const [contract, configKey, kind] of [
      ["webSearchProviders", "webSearch", "plugin-web-search-configured"],
      ["tools", null, "plugin-tool-configured"],
      ["webFetchProviders", "webFetch", "plugin-web-fetch-configured"],
    ] as const) {
      for (const plugin of params.registry.plugins) {
        if (
          (plugin.contracts?.[contract]?.length ?? 0) === 0 ||
          (contract === "webSearchProviders" && (plugin.providers?.length ?? 0) === 0)
        ) {
          continue;
        }
        const config = params.config.plugins?.entries?.[plugin.id]?.config;
        const configured = configKey
          ? isRecord(config) && isRecord(config[configKey])
          : hasPluginOwnedToolConfig(params.config, plugin);
        if (configured) {
          changes.push({ pluginId: plugin.id, kind });
        }
      }
    }

    const manifestMatchedPluginIds = new Set(changes.map((entry) => entry.pluginId));
    const setupPluginIds = resolveRelevantSetupAutoEnablePluginIds(
      params.config,
      params.registry,
      params.env,
      params.scopedAllowlist,
    ).filter((pluginId) => !manifestMatchedPluginIds.has(pluginId));
    for (const entry of resolvePluginSetupAutoEnableReasons({
      config: params.config,
      env: params.env,
      pluginIds: setupPluginIds,
      manifestRegistry: params.registry,
    })) {
      changes.push({
        pluginId: entry.pluginId,
        kind: "setup-auto-enable",
        reason: entry.reason,
      });
    }
  }

  return changes;
}

export function resolvePluginAutoEnableManifestRegistry(params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  manifestRegistry?: PluginManifestRegistry;
}): PluginManifestRegistry {
  if (params.manifestRegistry) {
    return params.manifestRegistry;
  }
  if (params.config.plugins?.enabled === false) {
    return EMPTY_PLUGIN_MANIFEST_REGISTRY;
  }
  const fetchOnly = !hasNonFetchManifestTrigger(params.config);
  if (fetchOnly && !hasEnabledWebProvider(params.config.tools?.web?.fetch)) {
    return EMPTY_PLUGIN_MANIFEST_REGISTRY;
  }
  let snapshot = getCurrentPluginMetadataSnapshot({
    config: params.config,
    env: params.env,
    allowWorkspaceScopedSnapshot: true,
  });
  if (!snapshot && normalizePluginsConfig(params.config.plugins).loadPaths.length === 0) {
    const candidate = getCurrentPluginMetadataSnapshot({
      env: params.env,
      allowWorkspaceScopedSnapshot: true,
      requireDefaultDiscoveryContext: true,
    });
    if (candidate?.policyHash === resolveInstalledPluginIndexPolicyHash(params.config)) {
      snapshot = candidate;
    }
  }
  const registry =
    snapshot?.manifestRegistry ??
    loadPluginMetadataSnapshot({
      config: params.config,
      env: params.env,
    }).manifestRegistry;
  if (fetchOnly && params.config.plugins?.allow?.length) {
    const owner = resolvePluginIdForConfiguredWebProvider(
      params.config.tools?.web?.fetch?.provider,
      registry,
      "webFetchProviders",
    );
    if (
      owner &&
      needsPluginAllowlistRepair(
        params.config,
        normalizePluginsConfig(params.config.plugins),
        normalizePluginId(owner),
      )
    ) {
      return EMPTY_PLUGIN_MANIFEST_REGISTRY;
    }
  }
  return registry;
}
