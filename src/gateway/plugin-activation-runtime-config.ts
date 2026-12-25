import type { AmbientEnvTriggerPolicy } from "../channels/config-presence.js";
import { applyPluginAutoEnableAsync } from "../config/plugin-auto-enable.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getPluginMetadataSnapshotCache, withPluginCache } from "../plugins/plugin-cache.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { isRecord } from "../utils.js";

function mergeEnabledEntries(
  runtimeValue: unknown,
  activationValue: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(activationValue)) {
    return undefined;
  }
  const runtimeEntries = isRecord(runtimeValue) ? runtimeValue : {};
  let nextEntries: Record<string, unknown> | undefined;
  for (const [id, activationEntry] of Object.entries(activationValue)) {
    if (!isRecord(activationEntry) || !Object.hasOwn(activationEntry, "enabled")) {
      continue;
    }
    const runtimeEntry = runtimeEntries[id];
    nextEntries ??= { ...runtimeEntries };
    nextEntries[id] = {
      ...(isRecord(runtimeEntry) ? runtimeEntry : {}),
      enabled: activationEntry.enabled,
    };
  }
  return nextEntries;
}

export function mergeActivationSectionsIntoRuntimeConfig(params: {
  runtimeConfig: OpenClawConfig;
  activationConfig: OpenClawConfig;
}): OpenClawConfig {
  const { runtimeConfig, activationConfig } = params;
  const nextChannels = mergeEnabledEntries(runtimeConfig.channels, activationConfig.channels);
  const activationPlugins = activationConfig.plugins;
  let nextPlugins: Record<string, unknown> | undefined;
  if (isRecord(activationPlugins)) {
    const runtimePlugins = isRecord(runtimeConfig.plugins) ? runtimeConfig.plugins : {};
    if (Array.isArray(activationPlugins.allow)) {
      nextPlugins = { ...runtimePlugins, allow: [...activationPlugins.allow] };
    }
    const nextEntries = mergeEnabledEntries(runtimePlugins.entries, activationPlugins.entries);
    if (nextEntries !== undefined) {
      nextPlugins = { ...runtimePlugins, ...nextPlugins, entries: nextEntries };
    }
  }
  if (nextChannels === undefined && nextPlugins === undefined) {
    return runtimeConfig;
  }
  return {
    ...runtimeConfig,
    ...(nextChannels === undefined ? {} : { channels: nextChannels as OpenClawConfig["channels"] }),
    ...(nextPlugins === undefined ? {} : { plugins: nextPlugins as OpenClawConfig["plugins"] }),
  };
}

type GatewayActivationOptions = {
  env: NodeJS.ProcessEnv;
  metadataSnapshot?: PluginMetadataSnapshot;
  ambientEnvTriggers?: AmbientEnvTriggerPolicy;
  assertCurrent?: () => void;
};

export async function resolveGatewayStartupPluginActivationConfig({
  runtimeConfig,
  activationSourceConfig,
  ...options
}: GatewayActivationOptions & {
  runtimeConfig: OpenClawConfig;
  activationSourceConfig: OpenClawConfig;
}): Promise<OpenClawConfig> {
  return mergeActivationSectionsIntoRuntimeConfig({
    runtimeConfig,
    activationConfig: await resolveGatewayReloadPluginActivationCandidate({
      ...options,
      sourceConfig: activationSourceConfig,
    }),
  });
}

export async function resolveGatewayReloadPluginActivationCandidate({
  sourceConfig,
  metadataSnapshot,
  ...options
}: GatewayActivationOptions & { sourceConfig: OpenClawConfig }): Promise<OpenClawConfig> {
  const apply = () =>
    applyPluginAutoEnableAsync({
      ...options,
      config: sourceConfig,
      manifestRegistry: metadataSnapshot?.manifestRegistry,
      discovery: metadataSnapshot?.discovery,
    });
  const { config } = await (metadataSnapshot
    ? withPluginCache(getPluginMetadataSnapshotCache(metadataSnapshot), apply)
    : apply());
  return config;
}
