import type { AgentRunDelegatedAuthority } from "../../infra/agent-run-authority.types.js";

export function computerRunOwner(authority: AgentRunDelegatedAuthority): string {
  return JSON.stringify([
    "agent",
    authority.operationalRunInstance.instanceId,
    authority.operationalRunInstance.runId,
    authority.lifecycleGeneration,
    authority.claimId,
  ]);
}
