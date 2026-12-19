import type { CapiSessionOptions, CreateSessionOptions } from "@microsoft/copilot-sdk";
import { buildAgentRuntimePlan } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AttemptParamsLike } from "./attempt-types.js";
import type { CopilotModelProviderInput, ResolvedCopilotProvider } from "./provider-bridge.js";

type ModelSelectionContext = Pick<
  Parameters<typeof buildAgentRuntimePlan>[0],
  "config" | "agentId" | "agentDir" | "workspaceDir"
> & { runtimePlan?: ReturnType<typeof buildAgentRuntimePlan> };

export function resolveCopilotReasoningEffort(
  thinkLevel: AttemptParamsLike["thinkLevel"] | undefined,
): AttemptParamsLike["reasoningEffort"] {
  return thinkLevel === "low" ||
    thinkLevel === "medium" ||
    thinkLevel === "high" ||
    thinkLevel === "xhigh"
    ? thinkLevel
    : undefined;
}

export function resolveCopilotSessionModel(
  model: Pick<CopilotModelProviderInput, "id" | "provider" | "params">,
  context: ModelSelectionContext,
): { model: string; capi?: CapiSessionOptions } {
  if (
    model.provider.trim().toLowerCase() !== "github-copilot" ||
    model.id.toLowerCase() !== "fusion"
  ) {
    return { model: model.id };
  }
  const runtimePlan =
    context.runtimePlan ??
    buildAgentRuntimePlan({
      config: context.config,
      agentId: context.agentId,
      agentDir: context.agentDir,
      workspaceDir: context.workspaceDir,
      provider: model.provider,
      modelId: model.id,
      model,
      harnessId: "copilot",
    });
  const fusionTier =
    runtimePlan.transport.resolveExtraParams().fusionTier ?? model.params?.fusionTier ?? "standard";
  if (fusionTier !== "standard" && fusionTier !== "high" && fusionTier !== "max") {
    throw new Error('[copilot] fusionTier must be "standard", "high", or "max"');
  }
  return { model: "fusion", capi: { fusionTier } };
}

export function buildCopilotSessionRouting(params: {
  selection: ReturnType<typeof resolveCopilotSessionModel>;
  provider: ResolvedCopilotProvider;
  reasoningEffort?: AttemptParamsLike["reasoningEffort"];
  gitHubToken?: string;
  telemetryEnabled?: boolean;
}): Pick<CreateSessionOptions, "model" | "github" | "inference"> {
  const { provider, selection, reasoningEffort, gitHubToken, telemetryEnabled } = params;
  const byok = provider.mode === "byok";
  return {
    model: byok ? `${provider.provider.name}/${provider.model.id}` : selection.model,
    github: {
      ...(byok ? { capi: { enabled: false } } : { capi: selection.capi }),
      ...(!byok && gitHubToken ? { token: gitHubToken } : {}),
      telemetryEnabled,
    },
    inference: {
      reasoningEffort,
      ...(byok ? { providers: [provider.provider], models: [provider.model] } : {}),
    },
  };
}
