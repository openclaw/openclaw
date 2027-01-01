import type { MemoryAudience } from "../../plugins/memory-provider-types.js";
import { resolveEmbeddedAttemptMemoryAudience } from "../embedded-agent-runner/run/attempt-memory-audience.js";
import type { RunCliAgentParams } from "./types.js";

export async function resolveCliMcpMemoryAudience(
  run: Pick<
    RunCliAgentParams,
    | "config"
    | "sessionId"
    | "senderIsOwner"
    | "sessionEntry"
    | "privateSession"
    | "sessionTarget"
    | "storePath"
    | "admittedRunContext"
  > & { assertCurrent?: () => void },
  grant: { agentId: string; sessionKey: string },
): Promise<{ memoryAudience?: MemoryAudience; privateSession?: true; release: () => void }> {
  const storePath = run.sessionTarget?.storePath ?? run.storePath;
  return await resolveEmbeddedAttemptMemoryAudience({
    run,
    agentId: grant.agentId,
    sessionKey: grant.sessionKey,
    sessionId: run.sessionId,
    admission: run.sessionEntry && storePath ? { entry: run.sessionEntry, storePath } : undefined,
    assertCallerCurrent: run.assertCurrent,
  });
}
