import { resolveProviderThinkingLevel } from "../../../auto-reply/thinking.js";
import { projectModelThinkingCompat } from "../../model-catalog-lookup.js";
import type { AgentSessionConfig } from "../../sessions/agent-session-types.js";
import { resolveEmbeddedCompactionThinkingLevel } from "../compaction-runtime-context.js";
import { mapThinkingLevel } from "../utils.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

export function createAttemptCompactionThinkingResolver(
  attempt: Pick<EmbeddedRunAttemptParams, "config" | "sessionKey" | "sandboxSessionKey">,
  agentId: string,
): NonNullable<AgentSessionConfig["resolveCompactionThinkingLevel"]> {
  return (model) => {
    const compat = projectModelThinkingCompat(model.compat);
    const catalog = [
      {
        provider: model.provider,
        id: model.id,
        api: model.api,
        reasoning: model.reasoning,
        ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
        ...(model.params ? { params: model.params } : {}),
        ...(compat ? { compat } : {}),
      },
    ];
    const route = { provider: model.provider, catalog, agentRuntime: "openclaw" } as const;
    const level = resolveEmbeddedCompactionThinkingLevel({
      ...route,
      config: attempt.config,
      modelId: model.id,
      compactionThinkingDefault: model.compactionThinkingDefault,
      agentId,
      sessionKey: attempt.sessionKey ?? attempt.sandboxSessionKey,
    });
    const providerLevel = resolveProviderThinkingLevel({
      ...route,
      model: model.id,
      level,
    });
    return mapThinkingLevel(providerLevel);
  };
}
