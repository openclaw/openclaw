import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolvePluginCodeModeExecutor } from "../../../plugins/code-mode-executor.js";
import { isCodeModeEngagedForModel, resolveCodeModeConfig } from "../../code-mode-runtime.js";
import type { ParticipationCeiling } from "../../participation-ceiling.js";
import { resolveSessionToolPolicyDigest } from "../session-tool-checkpoint.js";

type ParticipationCodeModeAttempt = {
  config?: OpenClawConfig;
  provider: string;
  modelId: string;
  model?: { compat?: unknown };
  codeModeOverride?: boolean | "auto";
  toolBindings?: Readonly<Record<string, unknown>>;
};

export function participationDisablesCodeMode(
  attempt: ParticipationCodeModeAttempt & { participationCeiling?: ParticipationCeiling },
  agentId: string,
): boolean {
  if (!attempt.participationCeiling) {
    return false;
  }
  const { executor } = resolveCodeModeConfig(attempt.config, agentId, {
    provider: attempt.provider,
    modelId: attempt.modelId,
  });
  if (executor !== "quickjs") {
    return true;
  }
  try {
    resolvePluginCodeModeExecutor(executor, attempt.config);
    return false;
  } catch {
    return true;
  }
}

export function selectSessionToolPolicyDigest(
  attempt: ParticipationCodeModeAttempt,
  agentId: string,
  participationCeiling: ParticipationCeiling | undefined,
  hasPin: (toolPolicy: string) => boolean,
): string {
  const shared = resolveSessionToolPolicyDigest(attempt.config, agentId, attempt.toolBindings);
  if (!participationCeiling) {
    return shared;
  }
  const codeMode = resolveCodeModeConfig(attempt.config, agentId, {
    provider: attempt.provider,
    modelId: attempt.modelId,
  });
  const ownerOnlyCodeMode =
    isCodeModeEngagedForModel(
      { enabled: attempt.codeModeOverride ?? codeMode.enabled },
      attempt.model,
    ) && participationDisablesCodeMode({ ...attempt, participationCeiling }, agentId);
  return !ownerOnlyCodeMode && hasPin(shared)
    ? shared
    : resolveSessionToolPolicyDigest(
        attempt.config,
        agentId,
        attempt.toolBindings,
        participationCeiling,
      );
}
