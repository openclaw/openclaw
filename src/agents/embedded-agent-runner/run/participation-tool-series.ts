import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isCodeModeEngagedForModel, resolveCodeModeConfig } from "../../code-mode-runtime.js";
import type { ParticipationCeiling } from "../../participation-ceiling.js";
import type { AgentToolSurfacePlanParams } from "../../tool-surface-plan.js";
import { resolveSessionToolPolicyDigest } from "../session-tool-checkpoint.js";

export function selectSessionToolPolicyDigest(
  attempt: {
    config?: OpenClawConfig;
    provider: string;
    modelId: string;
    model?: { compat?: unknown };
    runtimePlan?: AgentToolSurfacePlanParams["runtimePlan"];
    codeModeOverride?: boolean | "auto";
    toolBindings?: Readonly<Record<string, unknown>>;
  },
  agentId: string,
  participationCeiling: ParticipationCeiling | undefined,
  hasPin: (toolPolicy: string) => boolean,
): string {
  const shared = resolveSessionToolPolicyDigest(attempt.config, agentId, attempt.toolBindings);
  if (!participationCeiling) {
    return shared;
  }
  const codeMode = resolveCodeModeConfig(
    attempt.config,
    agentId,
    { provider: attempt.provider, modelId: attempt.modelId },
    attempt.runtimePlan?.modelProfile?.codeMode?.defaults,
  );
  const usesCodeMode = isCodeModeEngagedForModel(
    { enabled: attempt.codeModeOverride ?? codeMode.enabled },
    attempt.model,
  );
  return !usesCodeMode && hasPin(shared)
    ? shared
    : resolveSessionToolPolicyDigest(
        attempt.config,
        agentId,
        attempt.toolBindings,
        participationCeiling,
      );
}
