import { listAgentIds, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { resolveWorkspaceStateIdentity } from "../agents/workspace-state-identity.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

type MemoryWorkspace = {
  workspaceDir: string;
  agentIds: string[];
};

/** List configured agent workspaces once per canonical workspace identity. */
export function resolveMemoryWorkspaces(
  cfg: OpenClawConfig,
  options: { env?: NodeJS.ProcessEnv } = {},
): MemoryWorkspace[] {
  // An explicitly empty roster owns no workspaces. listAgentIds supplies the implicit owner
  // only for raw pre-roster configs.
  const byWorkspace = new Map<string, MemoryWorkspace>();
  for (const agentId of listAgentIds(cfg)) {
    const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId, options.env).trim();
    if (!workspaceDir) {
      continue;
    }
    const key = resolveWorkspaceStateIdentity(workspaceDir).workspacePath;
    const existing = byWorkspace.get(key);
    if (existing) {
      existing.agentIds.push(agentId);
    } else {
      byWorkspace.set(key, { workspaceDir, agentIds: [agentId] });
    }
  }
  return [...byWorkspace.values()];
}
