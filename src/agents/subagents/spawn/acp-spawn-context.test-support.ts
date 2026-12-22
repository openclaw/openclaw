import type { AgentEntryConfig } from "../../../config/types.agents.js";
type SpawnContext = Parameters<typeof import("./acp-spawn.js").spawnAcpDirect>[1];
export function channelContext(
  agentChannel: string,
  agentTo: string,
  overrides: Partial<SpawnContext> = {},
): SpawnContext {
  return {
    agentSessionKey: "agent:main:main",
    agentChannel,
    agentTo,
    agentAccountId: "default",
    ...overrides,
  };
}

export const requesterContext: SpawnContext = {
  agentSessionKey: "agent:main:telegram:direct:6098642967",
  agentChannel: "telegram",
  agentAccountId: "default",
  agentTo: "telegram:6098642967",
  agentThreadId: "1",
};

export function gatewayResponse(method?: string) {
  return method === "agent"
    ? { runId: "run-1" }
    : method === "sessions.patch" || method === "sessions.delete"
      ? { ok: true }
      : {};
}

export const acpAgent = (agent = "codex", backend?: string): AgentEntryConfig => ({
  runtime: { type: "acp", acp: { agent, ...(backend ? { backend } : {}) } },
});
