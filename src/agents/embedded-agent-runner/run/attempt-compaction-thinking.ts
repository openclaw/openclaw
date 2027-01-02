import type { AgentSessionConfig } from "../../sessions/agent-session-types.js";
import { prepareEmbeddedCompactionThinking } from "../compaction-runtime-context.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

export function createAttemptCompactionThinkingResolver(
  attempt: Pick<EmbeddedRunAttemptParams, "config" | "sessionKey" | "sandboxSessionKey">,
  agentId: string,
): NonNullable<AgentSessionConfig["resolveCompactionThinkingLevel"]> {
  return (model) =>
    prepareEmbeddedCompactionThinking({
      config: attempt.config,
      model,
      agentRuntime: "openclaw",
      agentId,
      sessionKey: attempt.sessionKey ?? attempt.sandboxSessionKey,
    }).initial.agentCoreThinkingLevel;
}
