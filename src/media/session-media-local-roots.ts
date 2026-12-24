import path from "node:path";
import type { OpenClawConfig } from "../config/types.js";
import { getAgentScopedMediaLocalRoots } from "./local-roots.js";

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
