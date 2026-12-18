import {
  buildDeprecatedPluginSdkSubpaths,
  normalizePluginSdkSpecifier,
} from "./compat/registry.js";
import { recordPluginSdkDeprecationUsage } from "./sdk-deprecation-usage.js";

const deprecatedSubpaths = buildDeprecatedPluginSdkSubpaths();

export function recordPluginSdkDeprecatedImport(pluginId: string, specifier: string): void {
  const subpath = normalizePluginSdkSpecifier(specifier);
  const record = deprecatedSubpaths.get(subpath);
  if (record) {
    recordPluginSdkDeprecationUsage(
      pluginId,
      subpath,
      subpath,
      record.replacement ?? "See the Plugin SDK migration guide.",
      record.status === "deprecated" ? record.removeAfter : undefined,
    );
  }
}
