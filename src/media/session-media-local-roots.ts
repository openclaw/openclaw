import path from "node:path";
import type { OpenClawConfig } from "../config/types.js";
import { getAgentScopedMediaLocalRoots } from "./local-roots.js";

/**
 * Host roots for a session's prompt, history and steering media reads, resolved on first use and
 * then reused by the returned getter.
 *
 * Keeps the agent-scoped roots and adds only the active session's own workspace, so a session in
 * a managed worktree re-reads media staged there, and media from the agent workspace stays
 * readable after a session moves into a worktree. Sibling worktrees and shared parents stay out.
 * `sessionOnly` drops the shared agent workspace too (Codex steering keeps that isolation).
 * Sandboxed sessions read through their sandbox bridge and never consult these roots.
 */
export function sessionMediaLocalRoots(params: {
  cfg?: OpenClawConfig;
  agentId?: string;
  sessionWorkspaceDir: string;
  sessionOnly?: boolean;
}): () => readonly string[] {
  let roots: readonly string[] | undefined;
  return () => {
    if (!roots) {
      const cfg = params.cfg ?? {};
      if (params.sessionOnly) {
        roots = getAgentScopedMediaLocalRoots(cfg, params.agentId, params.sessionWorkspaceDir);
      } else {
        const agentRoots = getAgentScopedMediaLocalRoots(cfg, params.agentId);
        const sessionRoot = path.resolve(params.sessionWorkspaceDir);
        roots = agentRoots.includes(sessionRoot) ? agentRoots : [...agentRoots, sessionRoot];
      }
    }
    return roots;
  };
}
