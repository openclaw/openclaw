import { findBundledPluginSource } from "../plugins/bundled-sources.js";

/** Config recovery and execution must select the same source for --bundled. */
export function resolveBundledInstallOption(
  raw: string,
  opts: { bundled?: boolean; marketplace?: string },
) {
  if (!opts.bundled) {
    return null;
  }
  if (opts.marketplace !== undefined) {
    return { ok: false as const, error: "Choose either --bundled or --marketplace." };
  }
  const pluginId = raw.trim();
  const bundled = findBundledPluginSource({ lookup: { kind: "pluginId", value: pluginId } });
  if (!bundled) {
    return { ok: false as const, error: `Unknown bundled plugin: ${pluginId}` };
  }
  return {
    ok: true as const,
    request: { source: "bundled" as const, pluginId: bundled.pluginId, spec: bundled.pluginId },
    localPath: bundled.localPath,
  };
}
