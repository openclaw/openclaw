import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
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
  const packageVersion = normalizeOptionalString(plugin.packageVersion);
  if (plugin.format === "bundle" && plugin.origin !== "bundled") {
    return normalizeOptionalString(plugin.version) ?? packageVersion;
  }
  return packageVersion ?? normalizeOptionalString(resolveReportedPluginVersion(plugin));
}
