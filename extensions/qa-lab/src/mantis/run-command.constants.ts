import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
export function resolveMantisWorktreeCleanupTimeoutMs() {
  return resolveTimeoutMs("plugin.qa-lab.mantis-worktree-cleanup", 2 * 60_000);
}
