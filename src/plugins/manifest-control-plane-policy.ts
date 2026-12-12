import {
  hasMeaningfulChannelConfigShallow,
  resolveChannelConfigRecord,
} from "../config/channel-config-activation.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readBundledDiscoveryModeMemoized } from "./bundled-discovery-state.js";
import { normalizePluginsConfig, type NormalizedPluginsConfig } from "./config-state.js";
import { isInstalledPluginEnabled } from "./installed-plugin-index.js";
import { resolveManifestOwnerBasePolicyBlock } from "./manifest-owner-policy.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";

/** Enforces owner-specific policy while preserving bundled speech/global compatibility. */
export function isManifestPluginOwnerAllowedByControlPlanePolicy(params: {
  plugin: Pick<PluginManifestRecord, "id" | "origin"> & {
    channels?: readonly string[];
  };
  config?: OpenClawConfig;
  /** Batch callers carry the policy normalized from this same config. */
  normalizedConfig?: NormalizedPluginsConfig;
  allowRestrictiveAllowlistBypass?: boolean;
  allowBundledProviderCompat?: boolean;
  /** Callers scoped to an explicit env read compat from that env's state root. */
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (!params.config?.plugins) {
    return true;
  }
  const config = params.config;
  const normalized = params.normalizedConfig ?? normalizePluginsConfig(config.plugins);
  // Global disable is owned by each runtime surface; bundled speech remains intentionally usable.
  const normalizedConfig = normalized.enabled ? normalized : { ...normalized, enabled: true };
  const block = resolveManifestOwnerBasePolicyBlock({
    plugin: params.plugin,
    normalizedConfig,
    allowRestrictiveAllowlistBypass:
      params.plugin.origin === "bundled" && params.allowRestrictiveAllowlistBypass === true,
  });
  if (block !== "not-in-allowlist") {
    return block === null;
  }
  if (params.plugin.origin !== "bundled") {
    return false;
  }
  const channelIds = params.plugin.channels ?? [params.plugin.id];
  if (
    channelIds.some((channelId) => {
      const channelConfig = resolveChannelConfigRecord(config, channelId);
      return (
        channelConfig?.enabled !== false &&
        hasMeaningfulChannelConfigShallow(channelConfig, channelId)
      );
    })
  ) {
    return true;
  }
  return (
    params.allowBundledProviderCompat === true &&
    readBundledDiscoveryModeMemoized(params.env) === "compat"
  );
}

export function isManifestPluginAvailableForControlPlane(
  params: Parameters<typeof isManifestPluginOwnerAllowedByControlPlanePolicy>[0] & {
    snapshot: Pick<PluginMetadataSnapshot, "index">;
    plugin: Pick<PluginManifestRecord, "enabledByDefault" | "enabledByDefaultOnPlatforms">;
    /** Batch callers prepare installed enablement for this same config and operation. */
    isInstalledPluginEnabled?: (pluginId: string) => boolean;
  },
): boolean {
  if (!isManifestPluginOwnerAllowedByControlPlanePolicy(params)) {
    return false;
  }
  if (params.plugin.origin === "bundled") {
    return true;
  }
  if (params.isInstalledPluginEnabled) {
    return params.isInstalledPluginEnabled(params.plugin.id);
  }
  return isInstalledPluginEnabled(
    params.snapshot.index,
    params.plugin.id,
    params.config,
    params.env,
  );
}
