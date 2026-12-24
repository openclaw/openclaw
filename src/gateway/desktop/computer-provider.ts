import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginOrigin } from "../../plugins/plugin-origin.types.js";

export function isBundledDesktopProvider(plugin: { id: string; origin: PluginOrigin } | undefined) {
  return plugin?.id === "cua-computer" && plugin.origin === "bundled";
}

export async function resolveBundledDesktopProvider(config: OpenClawConfig) {
  const { resolvePluginMetadataSnapshotAsync } =
    await import("../../plugins/plugin-metadata-snapshot.js");
  const snapshot = await resolvePluginMetadataSnapshotAsync({
    config,
    pluginIds: ["cua-computer"],
  });
  return isBundledDesktopProvider(snapshot.byPluginId.get("cua-computer")) ? snapshot : undefined;
}
