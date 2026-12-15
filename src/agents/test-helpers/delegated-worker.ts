import type { SessionEntry } from "../../config/sessions/types.js";

export function delegatedWorker(requesterAllow: string[], workerAllow?: string[]) {
  const sessionKey = "agent:worker:dashboard:task";
  const spawnedBy = "agent:front:main";
  const subagents = {
    allowAgents: ["worker"],
    delegateToolsTo: ["worker"],
    delegateToolsWithoutOwnAllowlist: true,
  };
  const config = {
    agents: {
      entries: {
        front: { tools: { allow: requesterAllow }, subagents },
        worker: { tools: { allow: workerAllow } },
      },
    },
  };
  const delegatedToolPolicy: NonNullable<SessionEntry["delegatedToolPolicy"]> = {
    requesterSessionKey: spawnedBy,
    targetAgentId: "worker",
    allow: [],
    requesterAllow,
    deny: [],
    requesterDeny: [],
  };
  const entry = {
    sessionId: "child-id",
    spawnedBy,
    spawnDepth: 1,
    inheritedToolPolicyVersion: 1 as const,
    inheritedToolAllow: requesterAllow,
    inheritedToolDeny:
      requesterAllow.includes("write") && !requesterAllow.includes("apply_patch")
        ? ["apply_patch"]
        : [],
    delegatedToolPolicy,
  };
  return {
    agentId: "worker",
    sessionKey,
    config,
    preparedSessionCapabilityStore: { [sessionKey]: entry },
  };
}
