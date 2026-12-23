import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolvePluginCodeModeExecutor } from "../../../plugins/code-mode-executor.js";
import type { CodeModeConfig, CodeModeExecBudget } from "../../code-mode-config.types.js";
import {
  hasCodeModeExecBudgetOverrides,
  isCodeModeEngagedForModel,
  projectCodeModeExecBudget,
  resolveCodeModeConfig,
} from "../../code-mode-runtime.js";
import type { ParticipationCeiling } from "../../participation-ceiling.js";
import type { ToolSearchConfig } from "../../tool-search-protocol.js";
import type { AgentToolSurfacePlanParams } from "../../tool-surface-plan.js";
import { getInProcessGatewayToolContext } from "../../tools/in-process-gateway.js";
import { resolveSessionToolPolicyDigest } from "../session-tool-checkpoint.js";

type ParticipationCodeModeAttempt = {
  config?: OpenClawConfig;
  provider: string;
  modelId: string;
  model?: { compat?: unknown };
  runtimePlan?: AgentToolSurfacePlanParams["runtimePlan"];
  codeModeOverride?: boolean | "auto";
  toolBindings?: Readonly<Record<string, unknown>>;
};

type ParticipantCodeModeBlocker =
  | { reason: "node_executor" }
  | { reason: "quickjs_unavailable"; detail: string };

export function participantCodeModeBlocker(
  config: OpenClawConfig | undefined,
  agentId: string,
  model?: { provider: string; modelId: string },
): ParticipantCodeModeBlocker | undefined {
  const { executor } = resolveCodeModeConfig(config, agentId, model);
  if (executor !== "quickjs") {
    return { reason: "node_executor" };
  }
  try {
    resolvePluginCodeModeExecutor(executor, config);
    return undefined;
  } catch (error) {
    return {
      reason: "quickjs_unavailable",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export function participationDisablesCodeMode(
  attempt: ParticipationCodeModeAttempt & { participationCeiling?: ParticipationCeiling },
  agentId: string,
): boolean {
  if (!attempt.participationCeiling) {
    return false;
  }
  return (
    participantCodeModeBlocker(attempt.config, agentId, {
      provider: attempt.provider,
      modelId: attempt.modelId,
    }) !== undefined
  );
}

export function selectSessionToolPolicyDigest(
  attempt: ParticipationCodeModeAttempt,
  agentId: string,
  participationCeiling: ParticipationCeiling | undefined,
  hasPin: (toolPolicy: string) => boolean,
  prepared?: {
    codeModeControlsEnabled: boolean;
    codeModeConfig?: Readonly<CodeModeConfig>;
  } & (
    | { toolSearchControlsEnabled?: false }
    | { toolSearchControlsEnabled: boolean; toolSearchConfig: ToolSearchConfig }
  ),
): string {
  const { config, toolBindings } = attempt;
  const defaults = attempt.runtimePlan?.modelProfile?.codeMode?.defaults;
  const model = { provider: attempt.provider, modelId: attempt.modelId };
  // Flush admission runs before planning. Participants also need the owner's
  // activation decision because their own prepared controls are always off.
  const activeOwnerConfig = () => {
    const resolved = resolveCodeModeConfig(config, agentId, model, defaults);
    const enabled = attempt.codeModeOverride ?? resolved.enabled;
    return isCodeModeEngagedForModel({ enabled }, attempt.model) ? resolved : undefined;
  };
  let budget: CodeModeExecBudget | undefined;
  if (
    !participationCeiling &&
    prepared?.codeModeControlsEnabled !== false &&
    hasCodeModeExecBudgetOverrides(defaults)
  ) {
    const active = prepared?.codeModeConfig ?? activeOwnerConfig();
    if (active) {
      const current = projectCodeModeExecBudget(active);
      const base = projectCodeModeExecBudget(resolveCodeModeConfig(config, agentId, model));
      if (current.some((value, index) => value !== base[index])) {
        budget = current;
      }
    }
  }
  const limits = prepared?.toolSearchControlsEnabled
    ? {
        toolSearchDefaultLimit: prepared.toolSearchConfig.searchDefaultLimit,
        // Two presentations can advertise the same limits but expose different schemas.
        // Authored selectors are already in the policy. Keep ordinary pin bytes stable.
        ...(config?.tools?.toolSearch === undefined && prepared.toolSearchConfig.include
          ? { toolSearchInclude: prepared.toolSearchConfig.include }
          : {}),
      }
    : budget && { codeModeExecBudget: budget };
  const orchestrator = getInProcessGatewayToolContext()?.startupRequiredAgentId === agentId;
  const digest = (ceiling?: ParticipationCeiling) =>
    resolveSessionToolPolicyDigest(config, agentId, toolBindings, ceiling, limits, orchestrator);
  const shared = digest();
  if (!participationCeiling) {
    return shared;
  }
  const ownerOnlyCodeMode =
    activeOwnerConfig() !== undefined &&
    participationDisablesCodeMode({ ...attempt, participationCeiling }, agentId);
  if (!ownerOnlyCodeMode && hasPin(shared)) {
    return shared;
  }
  return digest(participationCeiling);
}
