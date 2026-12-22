import { resolveStateDir } from "../config/paths.js";
import {
  hasActivePluginInstallRoots,
  resolveActivePluginInstallRoots,
} from "../plugins/install-root-context.js";

export { resolveConfigPath, resolveOAuthDir, resolveStateDir, STATE_DIR } from "../config/paths.js";
export { resolveRequiredHomeDir, resolveUserPath } from "../infra/home-dir.js";

export function resolveManagedResourceStateDir(): string {
  return hasActivePluginInstallRoots()
    ? resolveActivePluginInstallRoots().stateDir
    : resolveStateDir();
}
