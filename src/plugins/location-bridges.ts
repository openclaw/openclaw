import path from "node:path";
import { buildBundledPluginLoadPathAliases } from "./bundled-load-path-aliases.js";
import type { ExternalizedBundledPluginBridge } from "./externalized-bundled-plugins.js";
import { readPersistedInstalledPluginIndex } from "./installed-plugin-index-store.js";
import type { InstalledPluginIndexRecord } from "./installed-plugin-index.js";
import { loadPluginManifestRegistryForInstalledIndex } from "./manifest-registry-installed.js";
import {
  getOfficialExternalPluginCatalogEntry,
  getOfficialExternalPluginCatalogManifest,
  resolveOfficialExternalPluginId,
  resolveOfficialExternalPluginInstall,
} from "./official-external-plugin-catalog.js";
import { normalizePluginPolicyId } from "./plugin-policy-id.js";

type PersistedBundledPluginRecoveryLocation = {
  pluginId: string;
  loadPaths: readonly string[];
};

function buildBridgeFromPersistedBundledRecord(
  record: InstalledPluginIndexRecord,
): ExternalizedBundledPluginBridge | null {
  if (record.origin !== "bundled" || !record.enabled) {
    return null;
  }
  const officialEntry = getOfficialExternalPluginCatalogEntry(record.pluginId);
  const officialInstall = officialEntry
    ? resolveOfficialExternalPluginInstall(officialEntry)
    : null;
  const officialNpmSpec = officialInstall?.npmSpec?.trim();
  const npmSpec = officialNpmSpec ?? record.packageInstall?.npm?.spec;
  const expectedIntegrity = officialNpmSpec
    ? officialInstall?.expectedIntegrity?.trim()
    : undefined;
  const clawhubSpec = officialInstall?.clawhubSpec?.trim();
  if (!npmSpec && !clawhubSpec) {
    return null;
  }
  const officialChannelId = officialEntry
    ? getOfficialExternalPluginCatalogManifest(officialEntry)?.channel?.id?.trim()
    : undefined;
  const externalPluginId = officialEntry
    ? resolveOfficialExternalPluginId(officialEntry)?.trim()
    : undefined;
  return {
    bundledPluginId: record.pluginId,
    pluginId: externalPluginId || record.pluginId,
    ...(npmSpec ? { npmSpec } : {}),
    ...(expectedIntegrity ? { expectedIntegrity } : {}),
    ...(clawhubSpec ? { clawhubSpec } : {}),
    ...(record.enabledByDefault ? { enabledByDefault: true } : {}),
    ...(officialChannelId ? { channelIds: [officialChannelId] } : {}),
  };
}

export async function listPersistedBundledPluginLocationBridges(options: {
  workspaceDir?: string;
}): Promise<readonly ExternalizedBundledPluginBridge[]> {
  const index = await readPersistedInstalledPluginIndex();
  if (!index) {
    return [];
  }
  const bridges = index.plugins.flatMap((record) => {
    const bridge = buildBridgeFromPersistedBundledRecord(record);
    return bridge ? [bridge] : [];
  });
  if (bridges.length === 0) {
    return bridges;
  }
  const bridgeIds = new Set(
    bridges.map((bridge) => normalizePluginPolicyId(bridge.bundledPluginId)),
  );
  // Keep case-folded competitors for the registry's collision check. Portable bundles
  // declare their current ID in their payload, which can differ from the persisted ID.
  const pluginIds = new Set(
    index.plugins
      .filter(
        (record) =>
          record.format === "bundle" || bridgeIds.has(normalizePluginPolicyId(record.pluginId)),
      )
      .map((record) => record.pluginId),
  );
  const registry = loadPluginManifestRegistryForInstalledIndex({
    index,
    pluginIds: [...pluginIds],
    workspaceDir: options.workspaceDir,
    includeDisabled: true,
  });
  const channels = new Map(registry.plugins.map((plugin) => [plugin.id, plugin.channels]));
  for (const bridge of bridges) {
    const channelIds = channels.get(bridge.bundledPluginId);
    if (channelIds?.length) {
      bridge.channelIds = channelIds;
    }
  }
  return bridges;
}

export async function listPersistedBundledPluginRecoveryLocations(options: {
  env?: NodeJS.ProcessEnv;
}): Promise<readonly PersistedBundledPluginRecoveryLocation[]> {
  const index = await readPersistedInstalledPluginIndex(options);
  if (!index) {
    return [];
  }
  return index.plugins.flatMap((record) => {
    const rootDir = record.rootDir.trim();
    if (record.origin !== "bundled" || !path.isAbsolute(rootDir)) {
      return [];
    }
    const loadPaths = Array.from(
      new Set([rootDir, ...buildBundledPluginLoadPathAliases(rootDir).map((alias) => alias.path)]),
    );
    return [{ pluginId: record.pluginId, loadPaths }];
  });
}
