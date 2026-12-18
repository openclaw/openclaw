import type { NormalizedPluginsConfig } from "../../../plugins/config-state.js";
import { loadBundledPluginPublicArtifactModuleFromCandidatesSync } from "../../../plugins/public-surface-loader.js";

export function collectGitHubUpgradeWarnings(policy: NormalizedPluginsConfig): string[] {
  const artifact = loadBundledPluginPublicArtifactModuleFromCandidatesSync<{
    collectGitHubUpgradeWarnings: (policy: NormalizedPluginsConfig) => string[];
  }>({
    dirName: "github",
    artifactCandidates: ["upgrade-api.js"],
  });
  return artifact?.collectGitHubUpgradeWarnings(policy) ?? [];
}
