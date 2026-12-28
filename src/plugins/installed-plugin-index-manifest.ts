import type { InstalledPluginIndexRecord } from "./installed-plugin-index-types.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import { pluginCacheExistsSync } from "./plugin-cache-files.js";

type ManifestBackedRecord = Pick<
  PluginManifestRecord | InstalledPluginIndexRecord,
  "bundleFormat" | "format" | "manifestPath"
>;

export function isOptionalPluginManifestFile(record: ManifestBackedRecord): boolean {
  return record.format === "bundle" && record.bundleFormat === "claude";
}

export function hasOptionalMissingPluginManifestFile(record: ManifestBackedRecord): boolean {
  return isOptionalPluginManifestFile(record) && !pluginCacheExistsSync(record.manifestPath);
}
