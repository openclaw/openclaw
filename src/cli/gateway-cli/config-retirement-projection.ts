import { isDeepStrictEqual } from "node:util";
import { getConfigValueAtPath, unsetConfigValueAtPath } from "../../config/config-paths.js";
import { findLegacyConfigRuleIssues } from "../../config/legacy.shared.js";
import type { ConfigFileSnapshot } from "../../config/types.js";
import { listPluginDoctorLegacyConfigRules } from "../../plugins/doctor-contract-registry.js";

/** Admit only deletions declared by the plugin that owns the retired settings. */
export function hasOnlyRetiredPluginConfigRemovals(
  before: ConfigFileSnapshot,
  after: ConfigFileSnapshot,
): boolean {
  const withoutRetiredSettings = structuredClone(before.sourceConfig);
  for (const pluginId of Object.keys(before.sourceConfig.plugins?.entries ?? {})) {
    const rules = listPluginDoctorLegacyConfigRules({
      config: before.sourceConfig,
      pluginIds: [pluginId],
    });
    const retiredPaths = new Set(
      findLegacyConfigRuleIssues(before.sourceConfig, rules, before.parsed)
        .filter((issue) => !issue.reviewOnly)
        .map((issue) => issue.path),
    );
    for (const { path } of rules) {
      if (
        path.length > 4 &&
        path[0] === "plugins" &&
        path[1] === "entries" &&
        path[2] === pluginId &&
        path[3] === "config" &&
        retiredPaths.has(path.join(".")) &&
        getConfigValueAtPath(after.sourceConfig, path) === undefined
      ) {
        unsetConfigValueAtPath(withoutRetiredSettings, path, after.sourceConfig);
      }
    }
  }
  return isDeepStrictEqual(withoutRetiredSettings, after.sourceConfig);
}
