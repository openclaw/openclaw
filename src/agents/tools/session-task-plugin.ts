import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { ToolInputError, ToolAuthorizationError } from "./common.js";
export async function pinReload(config: OpenClawConfig, pluginId: string) {
  const { loadFreshManagedPluginMetadata } = await import("../../plugins/management-service.js");
  const { createInstalledPluginOwnershipResolver } =
    await import("../../plugins/installed-plugin-package-ownership.js");
  const { inspectPluginGenerationSourcesAsync } =
    await import("../../plugins/plugin-generation-worker.js");
  const { index, normalizePluginId } = await loadFreshManagedPluginMetadata(config, process.env);
  const owner = createInstalledPluginOwnershipResolver(index, process.env).resolveReload(pluginId);
  const entries = index.plugins.filter((entry) => entry.pluginId === pluginId);
  const entry = entries[0];
  if (
    !entry ||
    entries.length !== 1 ||
    !entry.enabled ||
    entry.origin === "bundled" ||
    normalizePluginId(pluginId) !== pluginId ||
    !owner.ok ||
    owner.value.pluginIds.length !== 1 ||
    owner.value.pluginIds[0] !== pluginId
  ) {
    throw new ToolInputError(
      "Choose an enabled, non-bundled plugin with an exact ID and a single-plugin package.",
    );
  }
  const { sourceDigests } = await inspectPluginGenerationSourcesAsync([
    {
      pluginId,
      rootDir: entry.rootDir,
      entryFile: entry.source === entry.manifestPath ? entry.source : undefined,
    },
  ]);
  const digest = sourceDigests[pluginId];
  if (!digest || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new ToolAuthorizationError("Cannot pin plugin source. Inspect the plugin first.");
  }
  return digest;
}
