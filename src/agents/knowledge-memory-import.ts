import { existsSync } from "node:fs";
import path from "node:path";
import type { readMemoryImportPage } from "../../extensions/memory-lancedb/api.js";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadFacadeModuleAtLocationSync } from "../plugin-sdk/facade-loader.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import {
  isManifestOwnerTrustedForInspection,
  passesManifestOwnerBasePolicy,
} from "../plugins/manifest-owner-policy.js";
import { loadPluginManifestRegistryForPluginRegistry } from "../plugins/plugin-registry.js";
import { resolvePluginRootPublicSurfaceLocation } from "../plugins/public-surface-runtime.js";

/** The selected memory slot belongs to Knowledge. Read the previous provider's data
 * through its installed public surface without starting its tools or capture hooks. */
export async function readLanceDbImportPage(
  config: OpenClawConfig,
  agentId: string,
  cursor?: string,
  signal?: AbortSignal,
) {
  const id = "memory-lancedb";
  const stateDir = resolveStateDir();
  const registry = loadPluginManifestRegistryForPluginRegistry({
    config,
    pluginIds: [id],
    includeDisabled: true,
  });
  const plugin = registry.plugins.find((record) => record.id === id);
  if (plugin) {
    const policy = {
      plugin,
      normalizedConfig: normalizePluginsConfig(config.plugins),
      rootConfig: config,
    };
    if (passesManifestOwnerBasePolicy(policy) && isManifestOwnerTrustedForInspection(policy)) {
      const location = resolvePluginRootPublicSurfaceLocation({
        pluginRoot: plugin.rootDir,
        pluginId: id,
        entrySource: plugin.source,
        origin: plugin.origin,
        artifactBasename: "api.js",
      });
      if (location) {
        const reader = loadFacadeModuleAtLocationSync<{
          readMemoryImportPage: typeof readMemoryImportPage;
        }>({
          location,
          pluginId: id,
        });
        return await reader.readMemoryImportPage({
          config,
          agentId,
          cursor,
          signal,
          stateDir,
          pluginRoot: plugin.rootDir,
        });
      }
    }
  }
  if (
    config.plugins?.entries?.[id]?.config?.dbPath ||
    existsSync(path.join(stateDir, "memory", "lancedb", "memories.lance"))
  ) {
    throw new Error(
      "The LanceDB reader is unavailable. Check that the Memory (LanceDB) plugin is installed, up to date, and allowed.",
    );
  }
  return { entries: [] };
}
