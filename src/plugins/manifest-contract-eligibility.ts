import { sortUniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isBundledProviderCompatContract } from "./bundled-provider-compat.js";
import { normalizePluginsConfig } from "./config-state.js";
import { createInstalledPluginEnabledPredicate } from "./installed-plugin-index.js";
import { isManifestPluginAvailableForControlPlane } from "./manifest-control-plane-policy.js";
import type { PluginManifestContractListKey, PluginManifestRecord } from "./manifest-registry.js";
import { resolvePluginMetadataSnapshot } from "./plugin-metadata-snapshot.js";
import type {
  PluginMetadataManifestView,
  PluginMetadataSnapshot,
} from "./plugin-metadata-snapshot.types.js";

export {
  isManifestPluginAvailableForControlPlane,
  isManifestPluginOwnerAllowedByControlPlanePolicy,
} from "./manifest-control-plane-policy.js";

export function hasManifestContractValue(params: {
  plugin: Pick<PluginManifestRecord, "contracts">;
  contract: PluginManifestContractListKey;
  value?: string;
}): boolean {
  const values = params.plugin.contracts?.[params.contract] ?? [];
  return values.length > 0 && (!params.value || values.includes(params.value));
}

export function listAvailableManifestContractPlugins(params: {
  snapshot: Pick<PluginMetadataSnapshot, "index" | "plugins">;
  contract: PluginManifestContractListKey;
  value?: string;
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): PluginManifestRecord[] {
  const normalizedConfig = normalizePluginsConfig(params.config?.plugins);
  const isEnabled = createInstalledPluginEnabledPredicate(
    params.snapshot.index.plugins,
    params.config,
    params.env,
  );
  return params.snapshot.plugins.filter(
    (plugin) =>
      hasManifestContractValue({
        plugin,
        contract: params.contract,
        value: params.value,
      }) &&
      isManifestPluginAvailableForControlPlane({
        snapshot: params.snapshot,
        plugin,
        config: params.config,
        normalizedConfig,
        isInstalledPluginEnabled: isEnabled,
        env: params.env,
        allowBundledProviderCompat: isBundledProviderCompatContract(params.contract),
      }),
  );
}

export function listAvailableManifestContractValues(
  params: Omit<Parameters<typeof listAvailableManifestContractPlugins>[0], "value">,
): string[] {
  return sortUniqueStrings(
    listAvailableManifestContractPlugins(params).flatMap(
      (plugin) => plugin.contracts?.[params.contract] ?? [],
    ),
  );
}

export function loadManifestContractSnapshot(
  params: Parameters<typeof loadManifestMetadataSnapshot>[0],
): PluginMetadataManifestView {
  const snapshot = loadManifestMetadataSnapshot(params);
  return {
    index: snapshot.index,
    plugins: snapshot.plugins,
    byPluginId: snapshot.byPluginId,
  };
}

export function loadManifestMetadataSnapshot(params: {
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): PluginMetadataSnapshot {
  return resolvePluginMetadataSnapshot({
    config: params.config,
    env: params.env ?? process.env,
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
    allowWorkspaceScopedCurrent: params.workspaceDir === undefined,
  });
}
