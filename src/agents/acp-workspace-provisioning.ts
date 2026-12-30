import { resolveAcpSessionCwd } from "@openclaw/acp-core/runtime/session-identifiers";
import type { SessionAcpMeta } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.js";
import {
  isImplicitAcpWorkspaceCandidate,
  resolveAgentWorkspaceProvisioning,
  type AgentWorkspaceProvisioning,
} from "./agent-scope-config.js";

export async function resolveAcpAgentWorkspaceProvisioningForTurn(params: {
  cfg: OpenClawConfig;
  agentId: string;
  workspaceDir?: string;
  cwd?: string;
  sessionKey?: string;
  sessionEntry?: { acp?: SessionAcpMeta };
}): Promise<AgentWorkspaceProvisioning> {
  if (!isImplicitAcpWorkspaceCandidate(params.cfg, params.agentId)) {
    return "standard";
  }
  const invocation = params.workspaceDir ? { workspaceDir: params.workspaceDir } : undefined;
  let cwd = params.cwd || resolveAcpSessionCwd(params.sessionEntry?.acp);
  if (!cwd && params.sessionKey) {
    const { resolveConfiguredAcpBindingSpecBySessionKey } =
      await import("../acp/persistent-bindings.resolve.js");
    cwd = resolveConfiguredAcpBindingSpecBySessionKey({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
    })?.cwd;
  }
  return resolveAgentWorkspaceProvisioning(
    params.cfg,
    params.agentId,
    cwd ? { ...invocation, cwd } : invocation,
  );
}
