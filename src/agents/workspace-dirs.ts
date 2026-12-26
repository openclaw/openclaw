import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveUserPath } from "../infra/home-dir.js";
import {
  listAgentEntries,
  listAgentIds,
  resolveAgentWorkspaceDir,
  withAgentRosterFactsBatch,
} from "./agent-scope-config.js";

export function listAgentWorkspaceDirs(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const ids = listAgentIds(cfg);
  const resolveDirs = () => ids.map((agentId) => resolveAgentWorkspaceDir(cfg, agentId, env));
  return ids.length < 2 ? resolveDirs() : [...new Set(withAgentRosterFactsBatch(cfg, resolveDirs))];
}

export function listExplicitAgentWorkspaceDirs(cfg: OpenClawConfig): string[] {
  const dirs = new Set<string>();
  for (const entry of listAgentEntries(cfg)) {
    const workspace = typeof entry.workspace === "string" ? entry.workspace.trim() : "";
    if (workspace) {
      dirs.add(resolveUserPath(workspace));
    }
  }
  return [...dirs];
}
