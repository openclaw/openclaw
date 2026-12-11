import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isCodeModeEngagedForModel, resolveCodeModeConfig } from "../../code-mode-runtime.js";
import type { ParticipationCeiling } from "../../participation-ceiling.js";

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
