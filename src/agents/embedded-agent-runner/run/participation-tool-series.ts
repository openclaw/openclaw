import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isCodeModeEngagedForModel, resolveCodeModeConfig } from "../../code-mode-runtime.js";
import type { ParticipationCeiling } from "../../participation-ceiling.js";

/**
 * A participant turn shares the owner's tool pin, except where Code Mode would run:
 * participant turns never use Code Mode, so their listing differs there.
 */
export function participationSplitsToolSeries(
  attempt: {
    config?: OpenClawConfig;
    provider: string;
    modelId: string;
    model?: { compat?: unknown };
    codeModeOverride?: boolean | "auto";
    participationCeiling?: ParticipationCeiling;
  },
  agentId: string,
): boolean {
  if (!attempt.participationCeiling) {
    return false;
  }
  const codeMode = resolveCodeModeConfig(attempt.config, agentId, {
    provider: attempt.provider,
    modelId: attempt.modelId,
  });
  return isCodeModeEngagedForModel(
    { enabled: attempt.codeModeOverride ?? codeMode.enabled },
    attempt.model,
  );
}
