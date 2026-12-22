import type { OpenClawConfig } from "../config/types.openclaw.js";
import { writePersistedInstalledPluginIndex } from "../plugins/installed-plugin-index-store-write.js";
import { loadInstalledPluginIndex } from "../plugins/installed-plugin-index.js";

export function createInstallWriter(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  workspaceDir: string,
  packageDir: string,
) {
  // Managed npm roots live outside discovery directories and are owned by the persisted ledger.
  return (installedAt?: string, version = "1.0.0", selector?: string) =>
    writePersistedInstalledPluginIndex(
      loadInstalledPluginIndex({
        config,
        env,
        workspaceDir,
        installRecords: {
          "installed-probe": {
            source: "npm",
            spec: selector ?? `installed-probe@${version}`,
            ...(selector ? { resolvedSpec: `installed-probe@${version}` } : {}),
            version,
            installPath: packageDir,
            ...(installedAt ? { installedAt } : {}),
          },
        },
      }),
      { env },
    );
}
