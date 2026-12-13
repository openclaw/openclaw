import { normalizeAgentId } from "../routing/session-key.js";

export function runtimeMemorySecretOwnerId(agentId: string): string {
  return `memory-provider:${normalizeAgentId(agentId)}`;
}
