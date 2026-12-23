import { normalizeOpenClawVersionBase } from "../config/version.js";
import { resolveCompatibilityHostVersion } from "../version.js";
import type { PluginRecord } from "./registry-types.js";

export function resolveReportedPluginVersion(
  plugin: PluginRecord,
  env?: NodeJS.ProcessEnv,
): string | undefined {
  if (plugin.origin !== "bundled") {
    return plugin.version;
  }
  return (
    normalizeOpenClawVersionBase(resolveCompatibilityHostVersion(env)) ??
    normalizeOpenClawVersionBase(plugin.version) ??
    plugin.version
  );
}

export function resolvePluginRuntimeVersion(plugin: PluginRecord): string | undefined {
  return plugin.origin === "bundled"
    ? resolveReportedPluginVersion(plugin)
    : (plugin.packageVersion ?? plugin.version);
}
