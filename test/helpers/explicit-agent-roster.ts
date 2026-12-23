import type { AgentEntryConfig } from "../../src/config/types.agents.js";

type Entries = Record<string, AgentEntryConfig>;

export function systemAgentRoster<T extends Entries>(agentId: string, entries: T) {
  return { ownership: "explicit" as const, defaults: { systemAgent: { agentId } }, entries };
}

export function sessionStoreRoster<T extends Entries>(agentId: string, entries: T) {
  return { ownership: "explicit" as const, defaults: { sessionStore: { agentId } }, entries };
}
