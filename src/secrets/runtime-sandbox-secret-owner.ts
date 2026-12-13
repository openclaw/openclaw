import { normalizeAgentId } from "../routing/session-key.js";
import { assertSecretOwnerAvailable } from "./runtime-degraded-state.js";

export function runtimeSandboxSecretOwnerId(agentId: string): string {
  return `agent-sandbox:${normalizeAgentId(agentId)}`;
}

export function assertRuntimeSandboxSecretOwnerAvailable(agentId: string): void {
  assertSecretOwnerAvailable("capability", runtimeSandboxSecretOwnerId(agentId));
}
